// Owner: TV1 — #14. Validate/tính giảm giá; reserve/release nhận transaction từ caller (TV3/TV5).
import { Injectable } from '@nestjs/common';
import { CatalogPricingPort, PromotionsPort, PromotionRulesPort } from '../../common/contracts/ports';
import type { ActivePromotion, Tx, PromotionSnapshot } from '../../common/contracts/ports';
import type * as Api from '../../common/contracts/api.generated';
import { ApiError } from '../../common/errors/api-error';
import { UnitOfWork } from '../../common/database/unit-of-work';
import { evaluatePromotion, normalizeCode } from './promotion-rules';
import { buildQuote, normalizeCartItems } from '../orders/domain/order-pricing';


const invalidPromotion = () => new ApiError(422, 'PROMOTION_INVALID', 'Mã không hợp lệ hoặc không đủ điều kiện');
const exhaustedPromotion = () => new ApiError(409, 'PROMOTION_EXHAUSTED', 'Mã khuyến mãi đã hết lượt sử dụng');
const alreadyUsedPromotion = () => new ApiError(409, 'PROMOTION_ALREADY_USED', 'Bạn đã sử dụng mã khuyến mãi này rồi');

@Injectable()
export class PromotionsService implements PromotionsPort, PromotionRulesPort {
  constructor(private readonly catalog: CatalogPricingPort, private readonly unitOfWork: UnitOfWork) {}

  private async hasUserUsedPromotion(
    tx: Tx,
    userId: string,
    promotionId: string,
    excludeOrderId?: string,
  ): Promise<boolean> {
    if (!tx.order?.findFirst) return false;
    const existing = await tx.order.findFirst({
      where: {
        userId,
        promotionId,
        status: { notIn: ['CANCELLED', 'PAYMENT_FAILED'] },
        ...(excludeOrderId ? { id: { not: excludeOrderId } } : {}),
      },
      select: { id: true },
    });
    return Boolean(existing);
  }

  /** GET /promotions — lấy danh sách mã khuyến mãi đang hoạt động và chưa được user hiện tại sử dụng. */
  listActive(userId?: string): Promise<ActivePromotion[]> {
    return this.unitOfWork.run(async tx => {
      const now = new Date();
      const [rows, usedOrders] = await Promise.all([
        tx.promotion.findMany({
          where: {
            active: true,
            startsAt: { lte: now },
            endsAt: { gt: now },
          },
          orderBy: [{ minSubtotal: 'asc' }, { code: 'asc' }],
        }),
        userId && tx.order?.findMany
          ? tx.order.findMany({
              where: {
                userId,
                promotionId: { not: null },
                status: { notIn: ['CANCELLED', 'PAYMENT_FAILED'] },
              },
              select: { promotionId: true },
            })
          : Promise.resolve([]),
      ]);
      const usedIds = new Set(
        usedOrders.map(o => o.promotionId).filter((id): id is string => typeof id === 'string'),
      );
      return rows
        .filter(p => (p.maxUses === null || p.usedCount < p.maxUses) && !usedIds.has(p.id))
        .map(p => ({
          id: p.id,
          code: p.code,
          type: p.type,
          value: p.value,
          minSubtotal: p.minSubtotal,
          maxDiscount: p.maxDiscount,
          maxUses: p.maxUses,
          usedCount: p.usedCount,
          startsAt: p.startsAt.toISOString(),
          endsAt: p.endsAt.toISOString(),
        }));
    });
  }

  /** POST /promotions/validate — không giữ lượt, subtotal luôn tính từ catalog. */
  validate(userId: string, input: Api.PromotionValidationRequest): Promise<Api.PromotionValidation> {
    return this.unitOfWork.run(async tx => {
      const items = await this.catalog.resolve(tx, normalizeCartItems(input.items));
      const subtotal = buildQuote(items, { promotionId: null, promotionCode: null, discount: 0 }).subtotal;
      const snapshot = await this.price(tx, input.code, subtotal, userId);
      return {
        code: snapshot.promotionCode ?? normalizeCode(input.code),
        subtotal,
        discount: snapshot.discount,
        total: subtotal - snapshot.discount,
        currency: 'VND' as const,
      };
    });
  }

  /** Dùng chung cho quote/create/retry (TV3). Không tăng counter. Kiểm tra giới hạn 1 lượt/người. */
  async price(
    tx: Tx,
    code: string | undefined,
    subtotal: number,
    userId?: string,
    excludeOrderId?: string,
  ): Promise<PromotionSnapshot> {
    if (!code) return { promotionId: null, promotionCode: null, discount: 0 };
    const promotion = await tx.promotion.findUnique({ where: { code: normalizeCode(code) } });
    if (!promotion) throw invalidPromotion();
    const result = evaluatePromotion(promotion, subtotal, new Date());
    if (!result.ok) throw result.reason === 'EXHAUSTED' ? exhaustedPromotion() : invalidPromotion();
    if (userId && (await this.hasUserUsedPromotion(tx, userId, promotion.id, excludeOrderId))) {
      throw alreadyUsedPromotion();
    }
    return { promotionId: promotion.id, promotionCode: promotion.code, discount: result.discount };
  }

  /** Giữ 1 lượt bằng UPDATE có điều kiện (an toàn khi đồng thời, ReadCommitted) và chặn 1 user dùng mã 2 lần. */
  // Lượt voucher được giữ trong tx tạo đơn hoặc thử lại, nên lỗi giữ kho sẽ rollback cả lượt này.
  async reserve(tx: Tx, promotionId: string, userId?: string, excludeOrderId?: string): Promise<void> {
    if (userId) {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      }
      if (await this.hasUserUsedPromotion(tx, userId, promotionId, excludeOrderId)) {
        throw alreadyUsedPromotion();
      }
    }
    const updated = await tx.$executeRaw`
      UPDATE "Promotion"
      SET "usedCount" = "usedCount" + 1, "version" = "version" + 1
      WHERE "id" = ${promotionId}::uuid AND "active" = true
        AND "startsAt" <= NOW() AND NOW() < "endsAt"
        AND ("maxUses" IS NULL OR "usedCount" < "maxUses")`;
    if (updated !== 1) throw exhaustedPromotion();
  }

  /** Trả đúng 1 lượt; caller (TV3/TV5) chỉ gọi khi reservation đang HELD/CONSUMED. */
  async release(tx: Tx, promotionId: string): Promise<void> {
    const updated = await tx.$executeRaw`
      UPDATE "Promotion"
      SET "usedCount" = "usedCount" - 1, "version" = "version" + 1
      WHERE "id" = ${promotionId}::uuid AND "usedCount" > 0`;
    if (updated !== 1) throw new Error(`Không thể trả lượt khuyến mãi ${promotionId}: usedCount đã bằng 0`);
  }
}

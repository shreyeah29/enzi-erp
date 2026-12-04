// Public surface of INV. Other modules import only from here (spec §7.3 rule 1).
export { InvModule } from './inv.module.js';
export { StockService, type MovementInput, type PostedMovement, type ReserveInput } from './stock.service.js';
export { TransferService, type DispatchGuard, type TransferDispatchCheck } from './transfer.service.js';
export { CountService } from './count.service.js';
export { MOVEMENT_TYPES, STOCK_STATUSES, type MovementType, type StockStatus } from './stock-math.js';

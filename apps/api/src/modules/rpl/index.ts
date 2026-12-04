// Public surface of RPL. Other modules import only from here (spec §7.3 rule 1).
export { RplModule } from './rpl.module.js';
export { SimilarItemService } from './similar-item.service.js';
export { ReplenishmentRunService } from './replenishment-run.service.js';
export { SALES_HISTORY_PORT, type SalesHistoryPort, type SaleRecord } from './sales-history.port.js';

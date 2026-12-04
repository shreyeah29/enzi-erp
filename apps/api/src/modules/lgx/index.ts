// Public surface of LGX. Other modules import only from here (spec §7.3 rule 1).
export { LgxModule } from './lgx.module.js';
export { ShipmentService } from './shipment.service.js';
export { CustomsService, CLEARED_EVENTS } from './customs.service.js';
export { LandedCostService, LANDED_COST_EVENTS } from './landed-cost.service.js';
export { DiscrepancyService } from './discrepancy.service.js';
export { shipmentLifecycle, DOC_TYPES, type ShipmentStatus } from './lgx.rules.js';
export {
  FORWARDER_PORT,
  CUSTOMS_BROKER_PORT,
  ManualForwarder,
  ManualCustomsBroker,
  type ForwarderPort,
  type CustomsBrokerPort,
} from './ports.js';

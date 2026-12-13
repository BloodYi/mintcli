// createSystemModule: used by the server entrypoint to mount protected system update routes.
export { createSystemModule } from './system.module.js';
export {
  evaluateHostPressure,
  hostResourcesService,
  type HostResourcesSnapshot,
  type PressureLevel,
} from './host-resources.service.js';

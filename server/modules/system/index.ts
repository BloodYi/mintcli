// createSystemModule: used by the server entrypoint to mount protected system update routes.
export { createSystemModule } from './system.module.js';
export {
  evaluateHostPressure,
  hostResourcesService,
} from './host-resources.service.js';
// startTaskIsolation: used by the server entrypoint to keep tasks from using up the server's memory.
export { startTaskIsolation } from './task-isolation.service.js';
export { createPrecompressedAssets } from './static-assets.service.js';

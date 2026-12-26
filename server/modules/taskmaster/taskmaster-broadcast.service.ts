import { WS_OPEN_STATE, connectedClients } from '@/modules/websocket/index.js';

/**
 * These frames are `type`-keyed and only TaskMasterContext, which lives on the
 * `/ws` chat socket, knows what to do with them. Broadcasting over the raw
 * `wss.clients` set instead delivered them to every `/shell`, `/plugin-ws` and
 * `/desktop-notifications` socket as well, where they were parsed and dropped —
 * and, on `/plugin-ws`, handed to third-party plugin frontends that have no
 * business seeing them. `connectedClients` is the `/ws`-only set every other
 * broadcast in the server already uses.
 */
function broadcastTaskMasterUpdate(type: string, projectId: string, payloadKey: string, payload: unknown): void {
    if (!projectId) return;
    const message = JSON.stringify({
        type,
        projectId,
        ...(payload === undefined ? {} : { [payloadKey]: payload }),
        timestamp: new Date().toISOString(),
    });
    connectedClients.forEach((client) => {
        if (client.readyState === WS_OPEN_STATE) client.send(message);
    });
}

/** Tells the open pages that a project's TaskMaster state changed. Used by taskmaster.routes.ts. */
export function broadcastTaskMasterProjectUpdate(projectId: string, taskMasterData: unknown): void {
    broadcastTaskMasterUpdate(
        'taskmaster-project-updated',
        projectId,
        'taskMasterData',
        taskMasterData,
    );
}

/** Tells the open pages to read a project's tasks again. Used by the task and PRD routes. */
export function broadcastTaskMasterTasksUpdate(projectId: string, tasksData?: unknown): void {
    broadcastTaskMasterUpdate('taskmaster-tasks-updated', projectId, 'tasksData', tasksData);
}

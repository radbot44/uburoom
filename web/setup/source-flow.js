// @ts-check
/** A response from a source editor the owner has already left. */
export class SourceFlowClosed extends Error {}

/**
 * Own the request before the server assigns a flow ID. Cancel can happen during
 * that first request just as it can during a check, sign-in or save.
 * @param {(path: string, data?: any, options?: {isCurrent: () => boolean}) => Promise<any>} api
 */
export function createSourceFlow(api) {
  /** @type {{id?: string}} */
  let editor = {};
  function close() {
    editor = {};
  }
  async function request(path, data) {
    const owner = editor;
    const isCurrent = () => editor === owner;
    try {
      const answer = await api(path, data, { isCurrent });
      if (isCurrent()) return answer;
    } catch (error) {
      if (isCurrent()) throw error;
    }
    throw new SourceFlowClosed();
  }
  async function start(type) {
    close();
    const owner = editor;
    const { flow } = await request('/setup/api/sources/setup', { type });
    owner.id = flow;
    return flow;
  }
  const step = (name, data = {}) => request('/setup/api/sources/setup/step', { flow: editor.id, step: name, ...data });
  return {
    close,
    start,
    step,
    request,
    get id() {
      return editor.id;
    },
  };
}

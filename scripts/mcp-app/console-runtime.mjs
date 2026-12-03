import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Agent Bridge 控制台', version: '2.0.1' });
function applyContext(context) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
}

app.onhostcontextchanged = applyContext;
const ready = app.connect().then(() => applyContext(app.getHostContext()));

window.agentBridgeApp = {
  async api(route, body) {
    await ready;
    if (!app.getHostCapabilities()?.serverTools) throw new Error('宿主没有提供控制台工具调用能力。');
    const result = await app.callServerTool({
      name: 'bridge_console_api',
      arguments: { route, ...(body !== undefined && { bodyJson: JSON.stringify(body) }) },
    }, { timeout: route === 'v2/session/create' ? 65_000 : 20_000 });
    const value = result.structuredContent;
    if (result.isError || value === undefined) {
      throw Object.assign(new Error(value?.message ?? '控制台请求失败'), { code: value?.code });
    }
    return value;
  },
  async openLink(url) {
    await ready;
    if (!app.getHostCapabilities()?.openLinks) return false;
    return !(await app.openLink({ url })).isError;
  },
};

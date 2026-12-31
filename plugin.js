import { bindWhenFree } from './vendor/startup.js';
import { startService } from './service.js';

export default {
  id: 'harness-inspector',
  async server(_input, options = {}) {
    if (!options.uiKey) return {};
    const port = Number(options.port || 34961);
    const primary = port === Number(options.pageHostPort || 34961);
    // Only the page service port is assigned by Magpie. The model endpoint is fixed.
    bindWhenFree(() => startService({ uiKey: options.uiKey, port, primary }), {
      failed: (error) => console.error('模型请求检查器:', error.code || error.name),
    });
    return {};
  },
};

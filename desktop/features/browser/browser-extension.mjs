/**
 * OMP 19.4.7 extension registering the native `desktop_browser` tool when
 * OMP Desktop's Browser Use feature is enabled for the active profile.
 */
export default function registerDesktopBrowser(pi) {
  const url = process.env.OMP_DESKTOP_BROWSER_URL;
  const token = process.env.OMP_DESKTOP_BROWSER_TOKEN;
  if (!url || !token) return;
  const planGuarded = process.env.OMP_DESKTOP_BROWSER_PLAN_GUARDED === '1';

  pi.registerTool({
    name: 'desktop_browser',
    label: 'Desktop Browser',
    ...(planGuarded && { loadMode: 'essential', approval: 'read' }),
    description: (planGuarded
      ? 'See and control the user’s visible embedded OMP Desktop browser tab next to this chat. While Plan mode is active, only snapshot and screenshot are permitted; after leaving Plan mode navigation and input are available again. '
      : 'See and control the user’s visible embedded OMP Desktop browser tab next to this chat. ') +
      'ALWAYS use this tool first when the user asks if you can see the browser, asks about the currently open page, ' +
      'or asks to browse/search/inspect/click/type/scroll in the browser. ' +
      'Perform ALL browsing steps visibly through this tool rather than scraping with curl in bash. ' +
      'Prefer action="snapshot" (fast, text + interactive elements, zero vision cost) for reading pages, finding buttons/links/inputs, and verifying navigation. ' +
      'Reserve action="screenshot" STRICTLY for tasks that require pixel vision (evaluating images/photos, checking visual layout/CSS/colors/charts, or reading text inside an image)—NEVER call screenshot just to read page text or confirm a click.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['snapshot', 'navigate', 'click', 'press', 'type', 'scroll', 'back', 'forward', 'reload', 'screenshot'],
          description: 'Action to perform. Use "snapshot" by default for reading DOM/text/elements. Use "screenshot" ONLY when pixel vision is strictly required for the task (never for routine text/navigation checks).',
        },
        reason: {
          type: 'string',
          description: 'For action="screenshot" only: brief explanation of why DOM snapshot text is insufficient and pixel vision is strictly required.',
        },
        url: {
          type: 'string',
          description: 'http:// or https:// URL to open (for action="navigate").',
        },
        index: {
          type: 'integer',
          description: 'Interactive element index from the latest snapshot (for action="click" or "type").',
        },
        selector: {
          type: 'string',
          description: 'Optional CSS selector fallback (for action="click" or "type").',
        },
        x: {
          type: 'number',
          description: 'Viewport X coordinate in pixels (optional for action="click", useful for canvas/iframe/lightbox arrows).',
        },
        y: {
          type: 'number',
          description: 'Viewport Y coordinate in pixels (optional for action="click", useful for canvas/iframe/lightbox arrows).',
        },
        key: {
          type: 'string',
          description: 'Key name for action="press" (e.g. "ArrowRight", "ArrowLeft", "Escape", "Enter", "PageDown").',
        },
        text: {
          type: 'string',
          description: 'Text to type into the target element (for action="type").',
        },
        submit: {
          type: 'boolean',
          description: 'Whether to submit the form or press Enter after typing (for action="type").',
        },
        direction: {
          type: 'string',
          enum: ['down', 'up', 'top', 'bottom'],
          description: 'Scroll direction (for action="scroll").',
        },
        amount: {
          type: 'integer',
          description: 'Pixels to scroll (for action="scroll").',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      const response = await fetch(`${url}/action`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(params || {}),
        signal,
      });
      const raw = await response.text();
      if (!response.ok) {
        let message = raw;
        try { message = JSON.parse(raw).error || raw; } catch {}
        throw new Error(message || `Desktop browser error (HTTP ${response.status})`);
      }
      let data;
      try { data = JSON.parse(raw); } catch { data = { raw }; }
      const { screenshot, ariaTree, ...summary } = data && typeof data === 'object' ? data : { result: data };
      const textOut = typeof ariaTree === 'string'
        ? `URL: ${summary.url || summary.origin || ''}\nTitle: ${summary.title || ''}\nViewport: ${summary.viewport?.width || 0}x${summary.viewport?.height || 0} (scrollY=${summary.scrollY || 0}, refs=${summary.refCount || 0})${summary.readOnly === true ? '\nRead-only shared page; interactive reference handles are not available.' : ''}\n\n${ariaTree}`
        : JSON.stringify(summary, null, 2);
      const content = [{ type: 'text', text: textOut }];
      if (typeof screenshot === 'string' && screenshot.length > 0) {
        content.push({ type: 'image', data: screenshot, mimeType: 'image/png' });
      }
      return { content };
    },
  });
}

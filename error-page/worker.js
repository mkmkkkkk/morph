/**
 * Morph Error Page Worker
 *
 * Sits in front of the Cloudflare Tunnel. Proxies normally when tunnel is up.
 * When tunnel is down (1033, 502, 530, etc.), shows a custom error page
 * with Morph branding + the original error details.
 */

export default {
  async fetch(request) {
    try {
      const response = await fetch(request);

      // Tunnel is up, pass through normally
      if (response.status < 500) {
        return response;
      }

      // 5xx or tunnel error — show custom page
      const errorCode = response.status;
      const cfRay = response.headers.get('cf-ray') || '';
      const errorText = await response.text();

      // Extract Cloudflare error code from body (e.g., "Error 1033")
      const cfErrorMatch = errorText.match(/Error (\d{4})/);
      const cfError = cfErrorMatch ? cfErrorMatch[1] : null;
      const displayCode = cfError || errorCode;

      const messages = {
        1033: 'Morph is sleeping — Mac is offline.',
        1031: 'Tunnel connection failed.',
        502: 'Relay is restarting...',
        503: 'Relay temporarily unavailable.',
        504: 'Relay took too long to respond.',
        530: 'Tunnel origin unreachable.',
      };
      const message = messages[displayCode] || `Origin returned ${errorCode}.`;

      return new Response(errorPage(displayCode, message, cfRay), {
        status: errorCode,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    } catch (err) {
      // fetch() itself threw — tunnel completely unreachable
      return new Response(errorPage(1033, 'Morph is sleeping — Mac is offline.', ''), {
        status: 530,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
  },
};

function errorPage(code, message, ray) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Morph — ${code}</title>
<style>
  @import url('https://fonts.googleapis.com/css2?family=VT323&display=swap');
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    background: #0a0a0a;
    color: #e0e0e0;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    min-height: 100vh;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .container {
    text-align: center;
    max-width: 420px;
  }
  .screen {
    width: 120px; height: 90px;
    background: #0d1a0d;
    border: 3px solid #3a3f42;
    border-radius: 8px;
    margin: 0 auto 32px;
    display: flex;
    align-items: center;
    justify-content: center;
    box-shadow: inset 0 0 20px rgba(0,255,0,0.05);
    position: relative;
  }
  .screen::after {
    content: '';
    position: absolute;
    bottom: -14px;
    right: 20px;
    width: 8px; height: 8px;
    background: #ff9f0a;
    border-radius: 50%;
    box-shadow: 0 0 6px rgba(255,159,10,0.6);
  }
  .cursor {
    font-family: 'VT323', monospace;
    color: #30d158;
    font-size: 24px;
    animation: blink 1s step-end infinite;
  }
  @keyframes blink { 50% { opacity: 0; } }
  .code {
    font-family: 'VT323', monospace;
    font-size: 64px;
    color: #fff;
    letter-spacing: 4px;
    margin-bottom: 12px;
  }
  .message {
    font-size: 17px;
    color: #999;
    margin-bottom: 32px;
    line-height: 1.5;
  }
  .meta {
    font-size: 12px;
    color: #444;
    line-height: 1.8;
  }
  .retry {
    display: inline-block;
    margin-top: 24px;
    padding: 10px 28px;
    background: rgba(99,106,255,0.12);
    color: #636AFF;
    border: 1px solid rgba(99,106,255,0.25);
    border-radius: 8px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
    transition: background 0.2s;
  }
  .retry:hover { background: rgba(99,106,255,0.2); }
</style>
</head>
<body>
<div class="container">
  <div class="screen"><span class="cursor">_</span></div>
  <div class="code">${code}</div>
  <div class="message">${message}</div>
  <a class="retry" href="javascript:location.reload()">Retry</a>
  <div class="meta">
    localhost${ray ? `<br>Ray: ${ray}` : ''}
    <br>${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC
  </div>
</div>
</body>
</html>`;
}

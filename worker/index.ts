// @ts-nocheck
export interface Env {
  RENEW_KV: KVNamespace;
  ASSETS: Fetcher; // Cloudflare Assets binding
  AUTH_PASSWORD?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  BARK_KEY?: string;
  PUSH_PLUS_TOKEN?: string;
  WEBHOOK_URL?: string;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // 1. Handle CORS Preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    // 2. Handle API Routes (/api/*)
    if (url.pathname.startsWith("/api/")) {
        return handleApiRequest(request, env, url);
    }

    // 3. Serve Static Assets (Frontend)
    // IMPORTANT: Since we use browser-side Babel, the browser requests './App' but the file is 'App.tsx'
    try {
        let assetResponse = await env.ASSETS.fetch(request);
        
        // If file found (200), return it
        if (assetResponse.ok) return assetResponse;

        // Smart Fallback for TSX/TS files
        if (assetResponse.status === 404) {
            const path = url.pathname;
            const filename = path.split('/').pop();

            // Only try to add extensions if it looks like a code module (no extension)
            if (filename && !filename.includes('.')) {
                // Try appending .tsx
                let tsxUrl = new URL(request.url);
                tsxUrl.pathname = path + ".tsx";
                let tsxResponse = await env.ASSETS.fetch(tsxUrl);
                if (tsxResponse.ok) return tsxResponse;

                // Try appending .ts
                let tsUrl = new URL(request.url);
                tsUrl.pathname = path + ".ts";
                let tsResponse = await env.ASSETS.fetch(tsUrl);
                if (tsResponse.ok) return tsResponse;
            }
        }
        
        // SPA Fallback: If not found and not an API call, serve index.html
        // (Only for root navigation, not for missing JS files to avoid errors)
        if (assetResponse.status === 404 && !url.pathname.includes('.')) {
             const indexResponse = await env.ASSETS.fetch(new URL("/", request.url));
             return indexResponse;
        }

        return new Response("Not Found", { status: 404 });
    } catch (e) {
        return new Response("Internal Server Error", { status: 500 });
    }
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    await checkAndNotify(env);
  },
};

// --- API Handler ---

async function handleApiRequest(request: Request, env: Env, url: URL): Promise<Response> {
    const authHeader = request.headers.get("Authorization");
    const validPassword = env.AUTH_PASSWORD || 'admin';
    
    // Auth Check for API
    if (!authHeader || authHeader !== `Bearer ${validPassword}`) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", ...CORS_HEADERS } });
    }

    // GET /api/data
    if (url.pathname.endsWith("/api/data") && request.method === "GET") {
      const events = await env.RENEW_KV.get("events", { type: "json" }) || [];
      const logs = await env.RENEW_KV.get("logs", { type: "json" }) || [];
      const settings = await env.RENEW_KV.get("settings", { type: "json" }) || {};
      return new Response(JSON.stringify({ events, logs, settings }), { headers: { "Content-Type": "application/json", ...CORS_HEADERS } });
    }

    // POST /api/data
    if (url.pathname.endsWith("/api/data") && request.method === "POST") {
      const body = await request.json();
      if (body.events) await env.RENEW_KV.put("events", JSON.stringify(body.events));
      if (body.logs) await env.RENEW_KV.put("logs", JSON.stringify(body.logs));
      if (body.settings) await env.RENEW_KV.put("settings", JSON.stringify(body.settings));
      return new Response(JSON.stringify({ success: true }), { headers: { "Content-Type": "application/json", ...CORS_HEADERS } });
    }

    // POST /api/trigger
    if (url.pathname.endsWith("/api/trigger") && request.method === "POST") {
      await checkAndNotify(env);
      return new Response(JSON.stringify({ success: true, message: "Triggered" }), { headers: { "Content-Type": "application/json", ...CORS_HEADERS } });
    }

    // POST /api/test-notify
    if (url.pathname.endsWith("/api/test-notify") && request.method === "POST") {
      const body = await request.json();
      const settings = body.settings || {};
      const type = body.type;
      
      try {
          await sendTestNotification(env, settings, type);
          return new Response(JSON.stringify({ success: true, message: `已发送测试消息到 ${type}` }), { headers: { "Content-Type": "application/json", ...CORS_HEADERS } });
      } catch(e) {
          return new Response(JSON.stringify({ success: false, message: "发送失败: " + e.message }), { status: 500, headers: { "Content-Type": "application/json", ...CORS_HEADERS } });
      }
    }

    return new Response("API Not Found", { status: 404, headers: CORS_HEADERS });
}

// --- LOGIC ---

async function checkAndNotify(env: Env) {
  const events: any[] = await env.RENEW_KV.get("events", { type: "json" }) || [];
  const settings: any = await env.RENEW_KV.get("settings", { type: "json" }) || {};
  
  if (!events.length) return;

  const today = new Date();
  const notifications: string[] = [];

  for (const evt of events) {
    const isMatch = checkDateMatch(evt, today);
    if (isMatch) {
      notifications.push(`📅 [Memo-Brutal] 提醒：${evt.name} 即将到来！\n备注：${evt.description || '无'}`);
    }
  }

  if (notifications.length > 0) {
    await sendNotifications(env, settings, notifications.join("\n\n"));
  }
}

function checkDateMatch(evt: any, today: Date): boolean {
    const target = new Date(evt.date);
    const reminderDays = evt.reminderDays || 0;
    
    // Check Date = Today + ReminderDays
    const checkDate = new Date(today);
    checkDate.setDate(today.getDate() + reminderDays);
    
    // Simple logic for cycles
    if (evt.cycleType === 'YEARLY') {
        return checkDate.getMonth() === target.getMonth() && checkDate.getDate() === target.getDate();
    }
    if (evt.cycleType === 'MONTHLY') {
        return checkDate.getDate() === target.getDate();
    }
    if (evt.cycleType === 'ONCE') {
        return checkDate.getFullYear() === target.getFullYear() && 
               checkDate.getMonth() === target.getMonth() && 
               checkDate.getDate() === target.getDate();
    }
    
    return false;
}

async function sendNotifications(env: Env, settings: any, message: string) {
    const telegramBotToken = settings.telegramBotToken || env.TELEGRAM_BOT_TOKEN;
    const telegramChatId = settings.telegramChatId || env.TELEGRAM_CHAT_ID;
    const barkKey = settings.barkKey || env.BARK_KEY;
    const pushPlusToken = settings.pushPlusToken || env.PUSH_PLUS_TOKEN;
    const webhookUrl = settings.webhookUrl || env.WEBHOOK_URL;

    if (telegramBotToken && telegramChatId) {
        await fetch(`https://api.telegram.org/bot${telegramBotToken}/sendMessage`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: telegramChatId, text: message }),
        });
    }
    if (barkKey) {
        await fetch(`https://api.day.app/${barkKey}/${encodeURIComponent(message)}`);
    }
    if (pushPlusToken) {
         await fetch('http://www.pushplus.plus/send', {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ token: pushPlusToken, title: 'Memo-Brutal', content: message })
        });
    }
    if (webhookUrl) {
         await fetch(webhookUrl, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message }),
        });
    }
}

async function sendTestNotification(env: Env, settings: any, type: string) {
    const msg = "🔔 Memo-Brutal 测试消息 / Test Message";
    if (type.includes('telegram')) {
         if (!settings.telegramBotToken || !settings.telegramChatId) throw new Error("缺少 Telegram 配置");
         await fetch(`https://api.telegram.org/bot${settings.telegramBotToken}/sendMessage`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: settings.telegramChatId, text: msg }),
        });
    } else if (type.includes('bark')) {
        if (!settings.barkKey) throw new Error("缺少 Bark Key");
        await fetch(`https://api.day.app/${settings.barkKey}/${encodeURIComponent(msg)}`);
    } else if (type.includes('pushplus')) {
         if (!settings.pushPlusToken) throw new Error("缺少 PushPlus Token");
         await fetch('http://www.pushplus.plus/send', {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ token: settings.pushPlusToken, title: '测试', content: msg })
        });
    } else if (type.includes('webhook')) {
         if (!settings.webhookUrl) throw new Error("缺少 Webhook URL");
         await fetch(settings.webhookUrl, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message: msg }),
        });
    } else {
        throw new Error("未知类型");
    }
}
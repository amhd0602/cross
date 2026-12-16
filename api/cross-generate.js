const ALLOWED_IMAGE_MODELS = new Set([
  "gemini-2.5-flash-image"
]);

// 許可するオリジン（必要に応じて独自ドメインを追加してください）
const ALLOWED_ORIGINS = new Set([
  "https://cross-ten-swart.vercel.app",
  "http://localhost:3000",
  "http://127.0.0.1:3000"
]);

// レート制限設定（サーバーレスインスタンス単位の防御）
const RATE_LIMIT_WINDOW_MS = 60_000;      // 1分間
const MAX_REQUESTS_PER_WINDOW = 6;        // 1IPあたり1分最大6回
const MIN_REQUEST_INTERVAL_MS = 4_000;    // 連続リクエスト最低間隔（4秒）
const GLOBAL_WINDOW_MS = 60 * 60_000;     // 1時間
const MAX_GLOBAL_REQUESTS_PER_HOUR = 120; // インスタンス全体の1時間上限

const rateLimitStore = new Map();
let globalWindowStart = Date.now();
let globalRequestCount = 0;

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (process.env.VERCEL_URL && origin === `https://${process.env.VERCEL_URL}`) {
    return true;
  }
  return false;
}

function getClientKey(req) {
  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) {
    return realIp.trim();
  }
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    const ips = forwarded.split(",").map((s) => s.trim()).filter(Boolean);
    if (ips.length > 0) return ips[0];
  }
  return req.socket?.remoteAddress || "unknown";
}

function cleanupRateLimitStore(now) {
  if (rateLimitStore.size < 500) return;
  for (const [key, entry] of rateLimitStore.entries()) {
    if (now - entry.windowStart > RATE_LIMIT_WINDOW_MS * 2) {
      rateLimitStore.delete(key);
    }
  }
}

function checkRateLimit(clientKey) {
  const now = Date.now();
  cleanupRateLimitStore(now);

  // 全体の安全弁（1時間あたりの上限）
  if (now - globalWindowStart > GLOBAL_WINDOW_MS) {
    globalWindowStart = now;
    globalRequestCount = 0;
  }
  if (globalRequestCount >= MAX_GLOBAL_REQUESTS_PER_HOUR) {
    return { allowed: false, retryAfterSec: 60 };
  }

  const entry = rateLimitStore.get(clientKey);
  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitStore.set(clientKey, {
      windowStart: now,
      lastRequestAt: now,
      count: 1
    });
    globalRequestCount += 1;
    return { allowed: true, retryAfterSec: 0 };
  }

  if (entry.lastRequestAt && now - entry.lastRequestAt < MIN_REQUEST_INTERVAL_MS) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((MIN_REQUEST_INTERVAL_MS - (now - entry.lastRequestAt)) / 1000)
    );
    return { allowed: false, retryAfterSec };
  }

  if (entry.count >= MAX_REQUESTS_PER_WINDOW) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((RATE_LIMIT_WINDOW_MS - (now - entry.windowStart)) / 1000)
    );
    return { allowed: false, retryAfterSec };
  }

  entry.count += 1;
  entry.lastRequestAt = now;
  globalRequestCount += 1;
  return { allowed: true, retryAfterSec: 0 };
}

function parseDataUrl(dataUrl) {
  if (!dataUrl || typeof dataUrl !== "string") return null;
  const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,(.+)$/i);
  if (!match) return null;
  const normalizedMime = match[1].toLowerCase() === "image/jpg" ? "image/jpeg" : match[1].toLowerCase();
  const base64Data = match[2].trim();
  // 約3MB相当までに制限
  if (!base64Data || base64Data.length > 4_200_000) return null;
  return {
    mimeType: normalizedMime,
    data: base64Data
  };
}

function resolveImageModel(requestedModel) {
  const envModel = (process.env.GEMINI_IMAGE_MODEL || "").trim();
  if (envModel && ALLOWED_IMAGE_MODELS.has(envModel)) {
    return envModel;
  }
  if (typeof requestedModel === "string" && ALLOWED_IMAGE_MODELS.has(requestedModel.trim())) {
    return requestedModel.trim();
  }
  return "gemini-2.5-flash-image";
}

function sanitizeLabel(value, fallback, maxLen = 60) {
  const cleaned = String(value || "")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
}

function buildInstructionPrompt({ imageA, imageB, goal, outputOrientation, hasImgA, hasImgB }) {
  const aspectLabel = outputOrientation === "landscape" ? "4:3（横長）" : "3:4（縦長）";
  const cleanGoal = sanitizeLabel(goal, "新しい実用アイデアを生み出す", 120);

  const basePrompt = [
    "あなたは「cross（Human Intelligence × Artificial Intelligence）」のためのアイデア可視化エンジンです。",
    `GOAL（問い・目的）：${cleanGoal}`,
    `出力アスペクト比：${aspectLabel}`,
    "GOAL（入力テキスト）の文脈や言葉の意味を読み取り、画像Aと画像Bのどちらが「基礎・主体・対象」となり、どちらが「変化・機能・推進力・環境などの要素」を与えるかを適切に判断してください。",
    "たとえば「未来のくだもの」のようにテーマが示された場合、単に片方の形にもう片方を当てはめただけの合体（例：くだもの型の乗り物）にするのではなく、GOALが指す本質（くだものとしての存在感や未来性）を軸に、もう一方の要素を自然に統合した1枚のビジュアルで表現してください。"
  ].join("\n");

  const attachmentNotes = [];
  if (hasImgA) {
    attachmentNotes.push(`添付画像1枚目：画像A（${sanitizeLabel(imageA?.name, "Image A", 60)}）`);
  }
  if (hasImgB) {
    attachmentNotes.push(`添付画像2枚目：画像B（${sanitizeLabel(imageB?.name, "Image B", 60)}）`);
  }

  const strictRules = [
    "",
    "【画像生成ルール】",
    ...(attachmentNotes.length ? attachmentNotes : []),
    "- GOALの文脈に沿ってAとBの役割（土台／要素・作用）を整理し、単なるコラージュや形だけの合体ではない新しいアイデア・仕組み・プロダクト・シーンを描いてください。",
    "- 画像内に文字・単語・アルファベット・数字・キャプション・ロゴ・透かし・吹き出し・UI表記を一切描かないでください（NO TEXT / NO LETTERS / NO LABELS / NO WATERMARKS）。"
  ].join("\n");

  return `${basePrompt}${strictRules}`;
}

export default async function handler(req, res) {
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    if (origin && !isAllowedOrigin(origin)) {
      return res.status(403).end();
    }
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  // ブラウザからのクロスオリジン不正呼び出しをブロック
  if (origin && !isAllowedOrigin(origin)) {
    return res.status(403).json({ error: "Forbidden origin" });
  }

  const clientKey = getClientKey(req);
  const rateCheck = checkRateLimit(clientKey);
  if (!rateCheck.allowed) {
    res.setHeader("Retry-After", String(rateCheck.retryAfterSec));
    return res.status(429).json({
      error: `リクエストが集中しています。${rateCheck.retryAfterSec}秒ほど待ってから再度お試しください。`,
      code: "RATE_LIMIT_EXCEEDED",
      retryAfterSec: rateCheck.retryAfterSec
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error("GEMINI_API_KEY is not configured");
    return res.status(500).json({ error: "サーバー設定エラーが発生しました。" });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const {
      imageA = null,
      imageB = null,
      goal = "",
      outputOrientation = "portrait",
      model = ""
    } = body;

    const aspectRatio = outputOrientation === "landscape" ? "4:3" : "3:4";
    const resolvedModel = resolveImageModel(model);
    const parsedA = parseDataUrl(imageA?.src);
    const parsedB = parseDataUrl(imageB?.src);

    if (imageA?.src && !parsedA) {
      return res.status(400).json({ error: "画像Aの形式またはサイズが不正です。" });
    }
    if (imageB?.src && !parsedB) {
      return res.status(400).json({ error: "画像Bの形式またはサイズが不正です。" });
    }
    // 画像なしの純粋なテキスト生成としての悪用を防止
    if (!parsedA && !parsedB) {
      return res.status(400).json({ error: "少なくとも1枚の画像を指定してください。" });
    }

    const instructionText = buildInstructionPrompt({
      imageA,
      imageB,
      goal,
      outputOrientation,
      hasImgA: Boolean(parsedA),
      hasImgB: Boolean(parsedB)
    });

    const parts = [{ text: instructionText }];
    if (parsedA) {
      parts.push({ inlineData: parsedA });
    }
    if (parsedB) {
      parts.push({ inlineData: parsedB });
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(resolvedModel)}:generateContent`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 50_000);

    let geminiRes;
    try {
      geminiRes = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts
            }
          ],
          generationConfig: {
            responseModalities: ["IMAGE"],
            imageConfig: {
              aspectRatio
            }
          }
        })
      });
    } finally {
      clearTimeout(timeoutId);
    }

    const geminiJson = await geminiRes.json();

    if (!geminiRes.ok) {
      console.error("Gemini API error:", geminiRes.status, geminiJson?.error?.message || "unknown");
      return res.status(502).json({
        error: "画像生成サービスでエラーが発生しました。時間をおいて再度お試しください。"
      });
    }

    const candidates = geminiJson?.candidates || [];
    let generatedImageUrl = null;
    let modelText = "";

    for (const cand of candidates) {
      const resParts = cand?.content?.parts || [];
      for (const p of resParts) {
        if (p?.inlineData?.data && !generatedImageUrl) {
          const mime = p.inlineData.mimeType || "image/png";
          generatedImageUrl = `data:${mime};base64,${p.inlineData.data}`;
        }
        if (p?.text) {
          modelText += (modelText ? "\n" : "") + p.text;
        }
      }
    }

    if (!generatedImageUrl) {
      return res.status(502).json({
        error: "画像を生成できませんでした。別の組み合わせや表現でお試しください。"
      });
    }

    const cleanGoal = sanitizeLabel(goal, "実用アイデア可視化", 120);
    const nameA = sanitizeLabel(imageA?.name, "A", 60);
    const nameB = sanitizeLabel(imageB?.name, "B", 60);

    return res.status(200).json({
      title: cleanGoal,
      desc: modelText || `「${nameA}」×「${nameB}」から導いた実用アイデアの可視化結果です。`,
      novelty: `掛け合わせ：${nameA} × ${nameB}（${aspectRatio}）`,
      imageUrl: generatedImageUrl
    });
  } catch (err) {
    console.error("cross-generate handler error:", err?.name || "Error");
    if (err?.name === "AbortError") {
      return res.status(504).json({ error: "画像生成がタイムアウトしました。再度お試しください。" });
    }
    return res.status(500).json({
      error: "サーバー内部で予期しないエラーが発生しました。"
    });
  }
}
```[cite: 10]

反映後に「りんごの絵（A）× ロケットの絵（B）」＋「未来のくだもの」で試して、りんご側がベースになった未来的な果物として出力されるか確認してみてください。
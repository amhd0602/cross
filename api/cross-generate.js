const ALLOWED_IMAGE_MODELS = new Set([
  "gemini-2.5-flash-image"
]);

// 同一インスタンス内での短時間レート制限（サーバーレス環境ではベストエフォート）
const RATE_LIMIT_WINDOW_MS = 60_000;   // 1分間
const MAX_REQUESTS_PER_WINDOW = 10;    // 1分あたり最大10回
const MIN_REQUEST_INTERVAL_MS = 3_000; // 連続リクエストの最低間隔（3秒）
const rateLimitStore = new Map();

function getClientKey(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function checkRateLimit(clientKey) {
  const now = Date.now();
  const entry = rateLimitStore.get(clientKey);

  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitStore.set(clientKey, {
      windowStart: now,
      lastRequestAt: now,
      count: 1
    });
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
  return { allowed: true, retryAfterSec: 0 };
}

function parseDataUrl(dataUrl) {
  if (!dataUrl || typeof dataUrl !== "string") return null;
  const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,(.+)$/i);
  if (!match) return null;
  const normalizedMime = match[1].toLowerCase() === "image/jpg" ? "image/jpeg" : match[1].toLowerCase();
  const base64Data = match[2].trim();
  if (!base64Data || base64Data.length > 8_000_000) return null;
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

function buildInstructionPrompt({ imageA, imageB, goal, outputOrientation, customPrompt, hasImgA, hasImgB }) {
  const aspectLabel = outputOrientation === "landscape" ? "4:3（横長）" : "3:4（縦長）";
  const cleanGoal = String(goal || "").trim().slice(0, 120) || "新しい実用アイデアを生み出す";

  const basePrompt = (customPrompt && typeof customPrompt === "string" && customPrompt.trim())
    ? customPrompt.trim().slice(0, 2000)
    : [
        "あなたは「cross（Human Intelligence × Artificial Intelligence）」のためのアイデア可視化エンジンです。",
        `GOAL（問い・目的）：${cleanGoal}`,
        `出力アスペクト比：${aspectLabel}`,
        "画像Aと画像Bを単に並べるコラージュではなく、両者の性質や構造を組み合わせ、GOALを叶える実用性のある新しいアイデア・道具・仕組み・シーンを1枚のビジュアルで表現してください。"
      ].join("\n");

  const attachmentNotes = [];
  if (hasImgA) {
    attachmentNotes.push(`添付画像1枚目：画像A（${String(imageA?.name || "Image A").slice(0, 60)}）`);
  }
  if (hasImgB) {
    attachmentNotes.push(`添付画像2枚目：画像B（${String(imageB?.name || "Image B").slice(0, 60)}）`);
  }

  const strictRules = [
    "",
    "【画像生成ルール】",
    ...(attachmentNotes.length ? attachmentNotes : []),
    "- 切り貼りや単なる合成ではなく、GOALに沿った新しいアイデア・仕組み・プロダクト・シーンとして自然に統合された1枚の画像を生成してください。",
    "- 画像内に文字・単語・アルファベット・数字・キャプション・ロゴ・透かし・吹き出し・UI表記を一切描かないでください（NO TEXT / NO LETTERS / NO LABELS / NO WATERMARKS）。"
  ].join("\n");

  return `${basePrompt}${strictRules}`;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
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
    return res.status(500).json({ error: "GEMINI_API_KEY is not configured on the server" });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const {
      imageA = null,
      imageB = null,
      goal = "",
      outputOrientation = "portrait",
      prompt = "",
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

    const instructionText = buildInstructionPrompt({
      imageA,
      imageB,
      goal,
      outputOrientation,
      customPrompt: prompt,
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

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(resolvedModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const geminiRes = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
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

    const geminiJson = await geminiRes.json();

    if (!geminiRes.ok) {
      return res.status(geminiRes.status).json({
        error: geminiJson?.error?.message || "Gemini API request failed",
        details: geminiJson?.error || null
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
        error: "Gemini response did not include an image",
        text: modelText || null
      });
    }

    const cleanGoal = String(goal || "").trim() || "実用アイデア可視化";
    return res.status(200).json({
      title: cleanGoal,
      desc: modelText || `「${imageA?.name || "A"}」×「${imageB?.name || "B"}」から導いた実用アイデアの可視化結果です。`,
      novelty: `掛け合わせ：${imageA?.name || "A"} × ${imageB?.name || "B"}（${aspectRatio}）`,
      imageUrl: generatedImageUrl
    });
  } catch (err) {
    return res.status(500).json({
      error: err?.message || "Unexpected server error"
    });
  }
}
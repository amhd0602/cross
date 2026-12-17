const ALLOWED_IMAGE_MODELS = new Set([
  "gemini-2.5-flash-image"
]);

const TEXT_PLANNER_MODEL = "gemini-2.5-flash";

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

function buildPlannerPrompt({ imageA, imageB, goal, hasImgA, hasImgB }) {
  const cleanGoal = sanitizeLabel(goal, "新しい実用アイデアを生み出す", 120);
  const labelA = sanitizeLabel(imageA?.name, "Image A", 60);
  const labelB = sanitizeLabel(imageB?.name, "Image B", 60);

  return [
    "あなたは「cross（Human Intelligence × Artificial Intelligence）」のアイデア設計ディレクターです。",
    `GOAL（ユーザーの問い・テーマ）：${cleanGoal}`,
    hasImgA ? `添付画像1枚目：画像A（${labelA}）` : "",
    hasImgB ? `添付画像2枚目：画像B（${labelB}）` : "",
    "",
    "【あなたの役割】",
    "1. GOALの言葉の意味と文脈を読み取り、画像Aと画像Bのどちらが『土台・カテゴリ（本来あるべき姿）』で、どちらが『機能・技術・文脈・エッセンスを与える要素』になるかを判断してください。",
    "2. 絶対に「片方の絵に、もう片方の見た目の部品（翼・噴射炎・タイヤ・窓など）をそのまま貼り付けただけの合体物」にしないでください。",
    "   - 悪い例：りんご × ロケット で「未来のくだもの」なのに、翼と噴射炎がついて宇宙を飛ぶ『りんご型ロケット』にしてしまう。",
    "   - 良い例：りんご × ロケット で「未来のくだもの」なら、あくまで『本当に食べられる次世代の果実』というカテゴリを保ったまま、ロケットが持つ文脈（宇宙環境での栽培、高エネルギー栄養、保護カプセルのような外皮や構造、無重力でも瑞々しさを保つ仕組みなど）を果実自身のデザイン・断面・質感へと昇華させる。",
    "3. 画像Aの雰囲気やモチーフの魅力を活かしつつ、GOALを叶える新しいアイデアを具体的な1枚のビジュアル描写に翻訳してください。",
    "4. ガラスの筒・シリンダー・カプセル・試験管・水槽・ショーケース・浮遊ホログラム・抽象的な発光オブジェは使わず、実在しそうな物理的な空間・製品・情景として描写してください。",
    "",
    "【出力フォーマット（必ずJSONのみ出力）】",
    "{",
    '  "ideaDescription": "ユーザーに表示する日本語のアイデア解説（1〜2文、簡潔でわかりやすく）",',
    '  "imagePrompt": "画像生成AIに渡す具体的なビジュアル描写。被写体の構造、質感、色合い、背景、ライティング、イラスト/写真のテイストを具体的に記述し、見た目の部品の単純な合体（翼や炎の付与など）を避けた1枚の完成ビジュアルを描写すること。矢印・ダウンロード記号・ピクトグラムのようなUIアイコンや図形記号は描かないこと。ガラスの筒・カプセル・浮遊ホログラム等の抽象UI演出は避け、画像内に文字やロゴを一切描かない指示も含めること。"',
    "}"
  ].filter(Boolean).join("\n");
}

function buildFallbackImagePrompt({ imageA, imageB, goal, outputOrientation }) {
  const aspectLabel = outputOrientation === "landscape" ? "4:3（横長）" : "3:4（縦長）";
  const cleanGoal = sanitizeLabel(goal, "新しい実用アイデアを生み出す", 120);
  const labelA = sanitizeLabel(imageA?.name, "Image A", 60);
  const labelB = sanitizeLabel(imageB?.name, "Image B", 60);

  return [
    `GOAL「${cleanGoal}」を叶える新しいアイデアのビジュアル（アスペクト比 ${aspectLabel}）。`,
    `モチーフ「${labelA}」と「${labelB}」の単なるパーツ合体やコラージュではなく、GOALが示す本来のカテゴリ・実用性を保ったまま両者の概念を自然に融合させた1枚のクリーンなビジュアルを描いてください。`,
    "矢印・ダウンロード記号・ピクトグラムのようなUIアイコンや図形記号は描かないでください。",
    "画像内に文字・単語・アルファベット・数字・キャプション・ロゴ・透かしを一切描かないでください（NO TEXT / NO LETTERS / NO WATERMARKS）。"
  ].join("\n");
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
    const aspectLabel = outputOrientation === "landscape" ? "4:3（横長）" : "3:4（縦長）";
    const resolvedModel = resolveImageModel(model);
    const parsedA = parseDataUrl(imageA?.src);
    const parsedB = parseDataUrl(imageB?.src);

    if (imageA?.src && !parsedA) {
      return res.status(400).json({ error: "画像Aの形式またはサイズが不正です。" });
    }
    if (imageB?.src && !parsedB) {
      return res.status(400).json({ error: "画像Bの形式またはサイズが不正です。" });
    }
    if (!parsedA && !parsedB) {
      return res.status(400).json({ error: "少なくとも1枚の画像を指定してください。" });
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 50_000);

    try {
      // ステップ1: テキストモデルでGOALの文脈・役割を解釈し、概念を統合したビジュアル指示を作成
      const plannerPrompt = buildPlannerPrompt({
        imageA,
        imageB,
        goal,
        hasImgA: Boolean(parsedA),
        hasImgB: Boolean(parsedB)
      });

      const plannerParts = [{ text: plannerPrompt }];
      if (parsedA) plannerParts.push({ inlineData: parsedA });
      if (parsedB) plannerParts.push({ inlineData: parsedB });

      const plannerEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(TEXT_PLANNER_MODEL)}:generateContent`;
      const plannerRes = await fetch(plannerEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ role: "user", parts: plannerParts }],
          generationConfig: {
            responseMimeType: "application/json",
            temperature: 0.7
          }
        })
      });

      let plannedIdeaDesc = "";
      let plannedImagePrompt = "";

      if (plannerRes.ok) {
        const plannerJson = await plannerRes.json();
        const rawText = plannerJson?.candidates?.[0]?.content?.parts
          ?.map((p) => p?.text || "")
          .join("")
          .trim();

        if (rawText) {
          try {
            const parsedPlan = JSON.parse(rawText);
            plannedIdeaDesc = sanitizeLabel(parsedPlan?.ideaDescription, "", 240);
            plannedImagePrompt = String(parsedPlan?.imagePrompt || "").trim();
          } catch {
            console.warn("Planner JSON parse fallback");
          }
        }
      } else {
        console.warn("Planner API non-ok status:", plannerRes.status);
      }

      const finalImagePrompt = [
        plannedImagePrompt || buildFallbackImagePrompt({ imageA, imageB, goal, outputOrientation }),
        "",
        `出力アスペクト比：${aspectLabel}`,
        "重要ルール：矢印・ダウンロード記号・ピクトグラムのようなUIアイコンや図形記号は描かないでください。また、画像内に文字・単語・アルファベット・数字・キャプション・ロゴ・透かし・吹き出し・UI表記を一切描かないでください（NO TEXT / NO LETTERS / NO LABELS / NO WATERMARKS）。"
      ].join("\n");

      // ステップ2: 翻訳されたコンセプト指示をもとに画像生成（片方のパーツ引きずりを防ぐためテキスト指示で描画）
      const imageEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(resolvedModel)}:generateContent`;
      const geminiRes = await fetch(imageEndpoint, {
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
              parts: [{ text: finalImagePrompt }]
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
        desc: plannedIdeaDesc || modelText || `「${nameA}」×「${nameB}」から導いた実用アイデアの可視化結果です。`,
        novelty: `掛け合わせ：${nameA} × ${nameB}（${aspectRatio}）`,
        imageUrl: generatedImageUrl
      });
    } finally {
      clearTimeout(timeoutId);
    }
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

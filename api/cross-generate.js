const ALLOWED_IMAGE_MODELS = new Set([
  "gemini-2.5-flash-image"
]);

const TEXT_PLANNER_MODEL = (process.env.GEMINI_PLANNER_MODEL || "").trim() || "gemini-3.8-flash";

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
  const labelA = sanitizeLabel(imageA?.name, "未指定", 60);
  const labelB = sanitizeLabel(imageB?.name, "未指定", 60);

  return [
    "あなたは視覚分析とアイデア設計を行うディレクターです。まず添付画像に実際に写っている事実を正確に言語化し、その事実をもとにGOALに沿った具体的なアイデアを設計してください。",
    `GOAL（テーマ・問い）：${cleanGoal}`,
    hasImgA ? `画像A（参考ファイル名：${labelA}）が添付されています。` : "画像Aは未添付です。",
    hasImgB ? `画像B（参考ファイル名：${labelB}）が添付されています。` : "画像Bは未添付です。",
    "",
    "【手順】",
    "ステップ1（視覚の事実言語化）：画像A・画像Bそれぞれについて、実際に画面に写っている被写体・建築・乗り物・地形・色・構造を客観的に言語化してください。ファイル名に引きずられず、見たままの実物を優先してください。未添付の画像は\"なし\"としてください。",
    "ステップ2（役割判断と発想）：言語化した画像A・画像Bの要素を活かし、GOALに沿った具体的なアイデアを1つ考えてください。どちらが土台・舞台となり、どちらが機能・技術・文脈を与えるかを整理してください。",
    "ステップ3（描画指示の作成）：GOALが「みらいののりもの」「へんてこロボット」「ゆめのスイーツ」「へんしんアイテム」「ふわふわのいきもの」の場合は、2つ並べたり台座や枠に乗せたりせず、画面中央に1つの合体オブジェクトとして描くimagePromptを作成してください（例：「みらいののりもの」で画像Aがユニコーン・画像Bがロケットなら、機首や正面コクピットにユニコーンの顔・ツノ・たてがみを融合した1機のロケット）。それ以外のGOALでは、部品を単純に貼り合わせた合体物や浮遊パネル・画面UIを避け、実在しそうな空間・構造・質感・光の情景として記述してください。",
    "   - 悪い例（共通）：左右に2つのモチーフを並べる、台座・比較線・カード枠を描く、文字やロゴを入れる。",
    "   - 良い例（のりもの融合）：画像Aの顔・ツノ・たてがみと画像Bの機体・翼・噴射を一体化した1つの乗り物。",
    "",
    "【出力フォーマット（必ずJSONのみ出力）】",
    "{",
    '  "visionA": "画像Aに写っている実物や特徴の客観的な言語化（未添付なら\"なし\"）",',
    '  "visionB": "画像Bに写っている実物や特徴の客観的な言語化（未添付なら\"なし\"）",',
    '  "ideaDescription": "ユーザーに表示する日本語のアイデア解説（1〜2文、簡潔でわかりやすく）",',
    '  "imagePrompt": "画像生成AIに渡す具体的なビジュアル描写。visionAとvisionBの要素を活かした実在感のある物理的シーン（被写体、構造、質感、色合い、ライティング、画風）を具体的に記述し、部品の単純合体や浮遊パネル・画面UIを避けること。画像内に文字やロゴを一切描かない指示も含めること。"',
    "}"
  ].filter(Boolean).join("\n");
}

function buildFallbackImagePrompt({ imageA, imageB, goal, outputOrientation }) {
  const aspectLabel = outputOrientation === "landscape" ? "4:3（横長）" : "3:4（縦長）";
  const cleanGoal = sanitizeLabel(goal, "新しい実用アイデアを生み出す", 120);
  const labelA = sanitizeLabel(imageA?.name, "Image A", 60);
  const labelB = sanitizeLabel(imageB?.name, "Image B", 60);

  const isVehiclePreset = cleanGoal === "みらいののりもの";
  const fusionLine = isVehiclePreset
    ? `画面中央に1つの合体した乗り物だけを描いてください（2つ並べない・台座や枠は描かない）。「${labelB}」の機体・翼・噴射をベースに、「${labelA}」の顔・ツノ・たてがみを機首や正面に融合した1機の乗り物にしてください。`
    : `モチーフ「${labelA}」と「${labelB}」の概念を融合させた1枚のクリーンなビジュアルを描いてください（2つ並べない・台座や枠は描かない）。`;

  return [
    `GOAL「${cleanGoal}」を叶える新しいアイデアのビジュアル（アスペクト比 ${aspectLabel}）。`,
    fusionLine,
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
      model = "",
      mode = "",
      visionA: userVisionA = "",
      visionB: userVisionB = ""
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
      // --- モード分岐: analyze（要素タグ抽出のみ・画像生成しない） ---
      if (mode === "analyze") {
        const analyzePrompt = [
          "添付画像に実際に写っている被写体・建築・乗り物・地形・色・構造・特徴を、短い要素（単語〜短い名詞句、各15文字以内を目安）に分解して抽出してください。",
          "長文の説明文ではなく、ユーザーが取捨選択しやすい要素リストにしてください。",
          "ファイル名に引きずられず、見たままの実物を優先してください。未添付の画像は[\"なし\"]としてください。",
          "施設名・駅名・地名・車両名・商品名・ブランド名などの固有名詞が画像の特徴から特定できる場合は、確信できる範囲で要素に含めてください。",
          "【出力フォーマット（必ずJSONのみ出力）】",
          "{",
          "  \"tagsA\": [\"要素1\", \"要素2\"],",
          "  \"tagsB\": [\"要素1\", \"要素2\"]",
          "}"
        ].join("\n");

        const analyzeParts = [{ text: analyzePrompt }];
        if (parsedA) analyzeParts.push({ inlineData: parsedA });
        if (parsedB) analyzeParts.push({ inlineData: parsedB });

        const plannerEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(TEXT_PLANNER_MODEL)}:generateContent`;
        const plannerRes = await fetch(plannerEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey
          },
          signal: controller.signal,
          body: JSON.stringify({
            contents: [{ role: "user", parts: analyzeParts }],
            generationConfig: {
              responseMimeType: "application/json",
              temperature: 0.2
            }
          })
        });

        if (!plannerRes.ok) {
          const errText = await plannerRes.text().catch(() => "");
          console.error("Analyze API error:", plannerRes.status, errText);
          return res.status(502).json({
            error: `画像の要素抽出に失敗しました（HTTP ${plannerRes.status}）。モデル名やAPI設定を確認してください。`,
            detail: errText.slice(0, 300)
          });
        }

        const plannerJson = await plannerRes.json();
        const rawText = plannerJson?.candidates?.[0]?.content?.parts
          ?.map((p) => p?.text || "")
          .join("")
          .trim();

        let parsedVision = { tagsA: [], tagsB: [], visionA: "", visionB: "" };
        try {
          parsedVision = JSON.parse(rawText || "{}");
        } catch {
          console.error("Analyze JSON parse error:", rawText);
          return res.status(502).json({
            error: "画像の要素抽出結果の解析に失敗しました。",
            detail: String(rawText || "").slice(0, 300)
          });
        }

        const normalizeTags = (arr, fallbackText, hasImg) => {
          if (!hasImg) return ["なし"];
          const splitPattern = new RegExp("[,、・/／\\r\\n]+");
          const rawList = Array.isArray(arr)
            ? arr
            : String(fallbackText || "").split(splitPattern);
          const stripLead = new RegExp("^[・•\\-*]+");
          const cleaned = [...new Set(
            rawList
              .map((t) => sanitizeLabel(String(t || "").replace(stripLead, "").trim(), "", 40))
              .filter(Boolean)
          )].slice(0, 16);
          return cleaned.length ? cleaned : ["特徴不明"];
        };

        const tagsA = normalizeTags(parsedVision?.tagsA, parsedVision?.visionA, Boolean(parsedA));
        const tagsB = normalizeTags(parsedVision?.tagsB, parsedVision?.visionB, Boolean(parsedB));

        return res.status(200).json({
          mode: "analyze",
          tagsA,
          tagsB,
          visionA: tagsA.join("、"),
          visionB: tagsB.join("、")
        });
      }

      // --- モード分岐: generate（確定したテキスト要素のみを使って画像生成） ---
      let plannedVisionA = sanitizeLabel(userVisionA, "", 300);
      let plannedVisionB = sanitizeLabel(userVisionB, "", 300);
      let plannedIdeaDesc = "";
      let plannedImagePrompt = "";

      if (mode === "generate" && (plannedVisionA || plannedVisionB)) {
        const cleanGoalText = sanitizeLabel(goal, "新しい実用アイデアを生み出す", 120);
        plannedIdeaDesc = `「${plannedVisionA || "なし"}」×「${plannedVisionB || "なし"}」をもとに「${cleanGoalText}」を可視化したアイデアです。`;
        plannedImagePrompt = [
          `テーマ（GOAL）：${cleanGoalText}`,
          `要素A：${plannedVisionA || "なし"}`,
          `要素B：${plannedVisionB || "なし"}`,
          "上記の要素Aと要素Bの具体的な実物・構造・特徴を活かし、テーマに沿った実在感のある物理的シーン（被写体、建築・構造、質感、色合い、ライティング）を1枚のクリーンなビジュアルとして描いてください。",
          "部品の単純な貼り合わせやコラージュ、空中に浮かぶガラス板・透明パネル・ホログラム・画面UIなどの抽象的なSF演出は避けてください。",
          `出力アスペクト比：${aspectLabel}`,
          "画像内に文字・単語・アルファベット・数字・キャプション・ロゴ・透かしを一切描かないでください（NO TEXT / NO LETTERS / NO WATERMARKS）。"
        ].join("\n");
      } else {
        // 既存のステップ1: テキストモデルでGOALの文脈・役割を解釈し、概念を統合したビジュアル指示を作成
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

      if (plannerRes.ok) {
        const plannerJson = await plannerRes.json();
        const rawText = plannerJson?.candidates?.[0]?.content?.parts
          ?.map((p) => p?.text || "")
          .join("")
          .trim();

        if (rawText) {
          try {
            const parsedPlan = JSON.parse(rawText);
            plannedVisionA = sanitizeLabel(parsedPlan?.visionA, "", 200);
            plannedVisionB = sanitizeLabel(parsedPlan?.visionB, "", 200);
            plannedIdeaDesc = sanitizeLabel(parsedPlan?.ideaDescription, "", 240);
            plannedImagePrompt = String(parsedPlan?.imagePrompt || "").trim();
            console.log("Planner vision:", JSON.stringify({ visionA: plannedVisionA, visionB: plannedVisionB, ideaDescription: plannedIdeaDesc }));
          } catch {
            console.warn("Planner JSON parse fallback");
          }
        }
      } else {
        console.warn("Planner API non-ok status:", plannerRes.status);
      }

      }

      const basePrompt = plannedImagePrompt || buildFallbackImagePrompt({ imageA, imageB, goal, outputOrientation });
      const vehiclePrefix = goal === "みらいののりもの"
        ? "【最優先構成】画面中央に1機の合体ロケットだけを描いてください。機首・正面コクピットに画像Aの顔・ツノ・たてがみを組み込み、胴体・翼・尾翼・噴射炎は画像Bのロケット1本に統合してください。ユニコーン単体や別々の乗り物を2つ並べてはいけません。\n"
        : "";

      const finalImagePrompt = [
        vehiclePrefix + basePrompt,
        "",
        `出力アスペクト比：${aspectLabel}`,
        "重要ルール：必ず画面中央に1つの合体オブジェクトだけを描き、2つのキャラクター・乗り物・物体を左右や前後に並べないでください（SINGLE SUBJECT ONLY / NO SIDE-BY-SIDE / NO TWO OBJECTS）。台座・枠・比較線・矢印・ピクトグラム・文字・ロゴ・透かしも一切描かないでください（NO TEXT / NO LETTERS / NO LABELS / NO WATERMARKS）。"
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

      const baseDesc = plannedIdeaDesc || modelText || `「${nameA}」×「${nameB}」から導いた実用アイデアの可視化結果です。`;
      const visionNote = (plannedVisionA || plannedVisionB)
        ? `\n[認識A: ${plannedVisionA || "なし"} / 認識B: ${plannedVisionB || "なし"}]`
        : "\n[認識: プランナー未反映・フォールバック]";

      return res.status(200).json({
        title: cleanGoal,
        desc: `${baseDesc}${visionNote}`,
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

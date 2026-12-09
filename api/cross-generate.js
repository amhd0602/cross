function parseDataUrl(dataUrl) {
  if (!dataUrl || typeof dataUrl !== "string") return null;
  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) return null;
  return {
    mimeType: match[1],
    data: match[2]
  };
}

function buildPracticalIdeaPrompt({ imageA, imageB, goal, outputOrientation, customPrompt }) {
  const aspectLabel = outputOrientation === "landscape" ? "4:3（横長）" : "3:4（縦長）";
  const cleanGoal = (goal || "").trim() || "新しい実用アイデアを生み出す";

  if (customPrompt && typeof customPrompt === "string" && customPrompt.trim()) {
    return customPrompt.trim();
  }

  return [
    "あなたは「cross（Human Intelligence × Artificial Intelligence）」のためのアイデア可視化エンジンです。",
    "GOAL（問い・目的）の言語に合わせて出力してください。",
    "",
    "【入力】",
    `- 画像A：${imageA?.name || "Image A"}`,
    `- 画像B：${imageB?.name || "Image B"}`,
    `- GOAL（問い・目的）：${cleanGoal}`,
    `- 出力アスペクト比：${aspectLabel}`,
    "",
    "【ルール】",
    "1. 画像Aと画像Bを単に並べる・切り貼りするだけのコラージュにはしないでください。",
    "2. 画像Aと画像Bが持つ性質・構造・役割の本質を組み合わせ、GOALを叶える「現実的かつ実用性のある新しいアイデア・道具・仕組み・シーン」を1つ考案してください。",
    "3. 考案した実用アイデアの仕組みや使い方が直感的に伝わる、クリーンで分かりやすい1枚の画像を、指定されたアスペクト比で生成してください。",
    "4. 画像内に余計な説明文やキャプションは入れず、ビジュアルそのものでアイデアを表現してください（必要な場合のみ最小限の記号やラベルに留める）。"
  ].join("\n");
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
      model = process.env.GEMINI_IMAGE_MODEL || "gemini-3.1-flash-image"
    } = body;

    const aspectRatio = outputOrientation === "landscape" ? "4:3" : "3:4";
    const instructionText = buildPracticalIdeaPrompt({
      imageA,
      imageB,
      goal,
      outputOrientation,
      customPrompt: prompt
    });

    const parts = [{ text: instructionText }];

    const parsedA = parseDataUrl(imageA?.src);
    if (parsedA) {
      parts.push({ inlineData: parsedA });
    }

    const parsedB = parseDataUrl(imageB?.src);
    if (parsedB) {
      parts.push({ inlineData: parsedB });
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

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
          responseModalities: ["IMAGE", "TEXT"],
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

    return res.status(200).json({
      title: (goal || "").trim() || "実用アイデア可視化",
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

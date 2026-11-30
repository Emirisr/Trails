import {
  CATEGORY_IDS,
  LlmItinerarySchema,
  type LlmItinerary,
  type Locale,
  type RouteSummary,
} from "@/types/travel";

const JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "subtitle", "places"],
  properties: {
    title: { type: "string" },
    subtitle: { type: "string" },
    places: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "category", "city", "editorialNote", "tip"],
        properties: {
          name: { type: "string" },
          category: { type: "string", enum: [...CATEGORY_IDS] },
          city: { type: "string" },
          editorialNote: { type: "string" },
          tip: { type: "string" },
        },
      },
    },
  },
} as const;

function buildEditorialPrompt(params: {
  mode: "destination" | "route";
  locale: Locale;
  destinationName: string;
  route?: RouteSummary;
}): { system: string; user: string } {
  const languageInstruction =
    params.locale === "tr"
      ? "Respond strictly in natural, refined Turkish (editöryal, dergi kalitesinde Türkçe). Never use emojis."
      : "Respond strictly in concise, refined editorial English (Monocle Travel Guide tone). Never use emojis.";

  const system = [
    "You are an editorial travel curator writing for a minimalist design-forward travel guide.",
    languageInstruction,
    "Rules:",
    "- Recommend ONLY real, currently existing, accurately named places that can be verified on OpenStreetMap or Google Places.",
    "- Include 15 to 18 places total, balanced across all 6 categories: must_see, eat, drink, viewpoint, museum, shopping (at least 2 per category).",
    "- Avoid generic tourist traps and vague entries like 'City Center' or 'Local Restaurant'. Use exact proper venue or landmark names.",
    "- editorialNote: exactly 1 crisp editorial sentence explaining why the place is worth visiting.",
    "- tip: concise actionable recommendation (what specific dish/drink to order, what room/detail to see, or best time of day).",
  ].join("\n");

  if (params.mode === "route" && params.route) {
    const corridorCities = [
      params.route.origin.name,
      ...params.route.waypoints.map((w) => w.name),
      params.route.destination.name,
    ].join(" -> ");

    return {
      system,
      user: `Curate a road-trip itinerary from ${params.route.origin.name} to ${params.route.destination.name} (${Math.round(
        params.route.distanceKm
      )} km driving corridor passing near: ${corridorCities}). Distribute stops along the entire corridor across all 6 categories.`,
    };
  }

  return {
    system,
    user: `Curate a city guide for ${params.destinationName}. Select iconic architecture, authentic local food, specialty coffee or historic bars, scenic viewpoints, standout museums, and artisan/vintage shopping streets across all 6 categories.`,
  };
}

async function callGemini(
  apiKey: string,
  system: string,
  user: string
): Promise<LlmItinerary | null> {
  const endpoint =
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 16000);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig: {
          temperature: 0.4,
          responseMimeType: "application/json",
          responseSchema: JSON_SCHEMA,
        },
      }),
      cache: "no-store",
    });

    if (!res.ok) return null;

    const payload = (await res.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };
    const rawText = payload.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) return null;

    const parsedJson = JSON.parse(rawText);
    const validated = LlmItinerarySchema.safeParse(parsedJson);
    return validated.success ? validated.data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAI(
  apiKey: string,
  system: string,
  user: string
): Promise<LlmItinerary | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 16000);

  try {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        temperature: 0.4,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "trails_itinerary",
            strict: true,
            schema: JSON_SCHEMA,
          },
        },
      }),
      cache: "no-store",
    });

    if (!res.ok) return null;

    const payload = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const rawText = payload.choices?.[0]?.message?.content;
    if (!rawText) return null;

    const parsedJson = JSON.parse(rawText);
    const validated = LlmItinerarySchema.safeParse(parsedJson);
    return validated.success ? validated.data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function hasConfiguredLlm(): boolean {
  return Boolean(
    process.env.GEMINI_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim()
  );
}

export async function curateWithLlm(params: {
  mode: "destination" | "route";
  locale: Locale;
  destinationName: string;
  route?: RouteSummary;
}): Promise<{ itinerary: LlmItinerary; provider: "gemini" | "openai" } | null> {
  const { system, user } = buildEditorialPrompt(params);

  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  if (geminiKey) {
    const itinerary = await callGemini(geminiKey, system, user);
    if (itinerary) return { itinerary, provider: "gemini" };
  }

  const openAiKey = process.env.OPENAI_API_KEY?.trim();
  if (openAiKey) {
    const itinerary = await callOpenAI(openAiKey, system, user);
    if (itinerary) return { itinerary, provider: "openai" };
  }

  return null;
}

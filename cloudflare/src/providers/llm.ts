import type {
  Env,
  LlmProvider,
  SummarizationInput,
  SummaryResult,
} from "../types";
import { formatTimestamp } from "../lib/text";
import { formatLocalDateContext, getConfiguredTimezone } from "../lib/time";
import { inferLanguagesFromText } from "./transcription";

const TEMPLATE_GUIDANCE: Record<string, string> = {
  meeting:
    "Focus on meeting outcomes: concise overview, key discussion points, explicit decisions made, and concrete action items with assignees/deadlines.",
  lecture:
    "Focus on educational synthesis: core thesis, structured concepts and frameworks, definitions, and study follow-ups.",
  interview:
    "Focus on insights from the interviewee: key themes, standout quotes/claims, open questions, and follow-up actions.",
  brainstorm:
    "Focus on ideas explored: problem framing, promising directions, tradeoffs, and next experiments.",
  solo:
    "Focus on capturing a personal voice memo cleanly: main thought, structured bullet points, and reminders/to-dos.",
};

function buildSummarizationPrompt(input: SummarizationInput): {
  system: string;
  user: string;
} {
  const guidance =
    TEMPLATE_GUIDANCE[input.template] ?? TEMPLATE_GUIDANCE.meeting;

  const transcriptBlock = input.transcriptLines
    .map(
      (l) =>
        `[chunk=${l.chunkSeq} t=${l.startMs}ms (${formatTimestamp(l.startMs)})] ${l.speakerId} (${l.speakerLabel}): ${l.text}`
    )
    .join("\n");

  const tz = getConfiguredTimezone(input.timeZone);
  const localDateContext = formatLocalDateContext(input.recordedAt, tz);

  const system = [
    "You are an accurate personal memory & conversation summarizer.",
    "The transcript may contain English, Mandarin Chinese, or natural EN+ZH code-switching.",
    "Preserve domain terms and respond primarily in the dominant language of the conversation (or cleanly reflect bilingual terms when code-switched).",
    guidance,
    "For actionItems:",
    "- Resolve `assignee` to a real person's name mentioned in the conversation whenever possible (or 'Me' if solo mode / first-person commitment). Only fall back to the speaker label if no name is inferable.",
    "- Resolve `dueDate` to ISO YYYY-MM-DD using the local recording date below whenever a concrete or relative deadline is mentioned (e.g., 'tomorrow', 'next Tuesday', 'by Friday', '这周五', '明天'); otherwise null.",
    "Return ONLY valid JSON matching this exact schema (no markdown fences):",
    JSON.stringify({
      title: "Short descriptive title (4-9 words)",
      languageTags: ["en", "zh"],
      overview: "2-4 sentence executive summary",
      keyPoints: ["Bullet point 1", "Bullet point 2"],
      decisions: ["Decision made (empty array if none)"],
      actionItems: [
        {
          title: "Concrete next step",
          assignee: "Resolved person name or 'Me' or null",
          dueDate: "YYYY-MM-DD or null",
          sourceStartMs: 12000,
        },
      ],
      speakerReconciliation: {
        "chunk1_speaker_1": "speaker_0",
      },
    }),
    "If there are multiple chunks and a speaker ID in a later chunk clearly continues a speaker from chunk 0, include a mapping in speakerReconciliation; otherwise return {}.",
  ].join("\n");

  const user = [
    `Recorded at (local ${tz}): ${localDateContext}`,
    `Recorded at (UTC): ${input.recordedAt}`,
    `Mode: ${input.consentMode}`,
    `Template: ${input.template}`,
    "",
    "Transcript:",
    transcriptBlock.slice(0, 120_000),
  ].join("\n");

  return { system, user };
}

function stripJsonFences(rawText: string): string {
  return rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

function parseLlmJson(rawText: string, fallbackModel: string): SummaryResult {
  const parsed = JSON.parse(stripJsonFences(rawText)) as Partial<SummaryResult>;
  return {
    title:
      typeof parsed.title === "string" && parsed.title.trim()
        ? parsed.title.trim()
        : "Untitled Recording",
    languageTags: Array.isArray(parsed.languageTags)
      ? parsed.languageTags.filter((x): x is string => typeof x === "string")
      : [],
    overview:
      typeof parsed.overview === "string" && parsed.overview.trim()
        ? parsed.overview.trim()
        : "Summary unavailable.",
    keyPoints: Array.isArray(parsed.keyPoints)
      ? parsed.keyPoints.filter((x): x is string => typeof x === "string")
      : [],
    decisions: Array.isArray(parsed.decisions)
      ? parsed.decisions.filter((x): x is string => typeof x === "string")
      : [],
    actionItems: Array.isArray(parsed.actionItems)
      ? parsed.actionItems
          .filter((a) => a && typeof a.title === "string" && a.title.trim())
          .map((a) => ({
            title: a.title.trim(),
            assignee: a.assignee ?? null,
            dueDate: a.dueDate ?? null,
            sourceStartMs:
              typeof a.sourceStartMs === "number" ? a.sourceStartMs : null,
          }))
      : [],
    speakerReconciliation:
      parsed.speakerReconciliation &&
      typeof parsed.speakerReconciliation === "object"
        ? (parsed.speakerReconciliation as Record<string, string>)
        : {},
    model: fallbackModel,
  };
}

export class AnthropicLlmProvider implements LlmProvider {
  readonly name = "anthropic";

  constructor(
    private readonly apiKey: string,
    private readonly model = "claude-sonnet-4-20250514"
  ) {}

  private async completeJson(
    system: string,
    user: string
  ): Promise<{ text: string; model: string }> {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 2048,
        temperature: 0.2,
        system,
        messages: [{ role: "user", content: user }],
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Anthropic LLM failed (${response.status}): ${errText}`);
    }

    const payload = (await response.json()) as {
      content?: Array<{ type: string; text?: string }>;
      model?: string;
    };
    return {
      text: payload.content?.find((c) => c.type === "text")?.text ?? "{}",
      model: payload.model ?? this.model,
    };
  }

  async summarize(input: SummarizationInput): Promise<SummaryResult> {
    const { system, user } = buildSummarizationPrompt(input);
    const { text, model } = await this.completeJson(system, user);
    return parseLlmJson(text, model);
  }
}

export class OpenAiLlmProvider implements LlmProvider {
  readonly name = "openai";

  constructor(
    private readonly apiKey: string,
    private readonly model = "gpt-4o-mini"
  ) {}

  private async completeJson(
    system: string,
    user: string
  ): Promise<{ text: string; model: string }> {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`OpenAI LLM failed (${response.status}): ${errText}`);
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      model?: string;
    };
    return {
      text: payload.choices?.[0]?.message?.content ?? "{}",
      model: payload.model ?? this.model,
    };
  }

  async summarize(input: SummarizationInput): Promise<SummaryResult> {
    const { system, user } = buildSummarizationPrompt(input);
    const { text, model } = await this.completeJson(system, user);
    return parseLlmJson(text, model);
  }
}

export class OpenRouterLlmProvider implements LlmProvider {
  readonly name = "openrouter";

  constructor(
    private readonly apiKey: string,
    private readonly model = "google/gemini-4-hydrogen",
    private readonly siteUrl = "https://pixel-watch-recorder.local"
  ) {}

  private async completeJson(
    system: string,
    user: string
  ): Promise<{ text: string; model: string }> {
    const response = await fetch(
      "https://openrouter.ai/api/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": this.siteUrl,
          "X-Title": "Pixel Watch Recorder",
        },
        body: JSON.stringify({
          model: this.model,
          temperature: 0.2,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      }
    );

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`OpenRouter LLM failed (${response.status}): ${errText}`);
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      model?: string;
    };
    return {
      text: payload.choices?.[0]?.message?.content ?? "{}",
      model: payload.model ?? this.model,
    };
  }

  async summarize(input: SummarizationInput): Promise<SummaryResult> {
    const { system, user } = buildSummarizationPrompt(input);
    const { text, model } = await this.completeJson(system, user);
    return parseLlmJson(text, model);
  }
}

export class MockLlmProvider implements LlmProvider {
  readonly name = "mock";

  async summarize(input: SummarizationInput): Promise<SummaryResult> {
    const fullText = input.transcriptLines.map((l) => l.text).join(" ");
    const langs = inferLanguagesFromText(fullText);
    const firstLine = input.transcriptLines[0]?.text ?? "Voice recording";
    const title =
      input.consentMode === "solo"
        ? `Voice Memo: ${firstLine.slice(0, 42)}`
        : `Session Summary: ${firstLine.slice(0, 38)}`;

    return {
      title,
      languageTags: langs.length > 0 ? langs : ["en"],
      overview: `Captured ${input.transcriptLines.length} utterances (${input.template} template).`,
      keyPoints: input.transcriptLines
        .slice(0, 3)
        .map((l) => `${l.speakerLabel}: ${l.text.slice(0, 120)}`),
      decisions: [],
      actionItems:
        input.transcriptLines.length > 0
          ? [
              {
                title: "Review transcript and follow up on next steps",
                assignee: input.transcriptLines[0].speakerLabel,
                dueDate: null,
                sourceStartMs: input.transcriptLines[0].startMs,
              },
            ]
          : [],
      speakerReconciliation: {},
      model: "mock-llm",
    };
  }
}

export function createLlmProvider(env: Env): LlmProvider {
  const choice = (env.LLM_PROVIDER || "openrouter").toLowerCase();
  if (choice === "mock") {
    return new MockLlmProvider();
  }
  if (choice === "openrouter") {
    if (!env.OPENROUTER_API_KEY) {
      throw new Error(
        "LLM_PROVIDER is set to 'openrouter' but OPENROUTER_API_KEY secret is not configured."
      );
    }
    return new OpenRouterLlmProvider(
      env.OPENROUTER_API_KEY,
      env.OPENROUTER_LLM_MODEL || "google/gemini-4-hydrogen",
      env.PUBLIC_BASE_URL || "https://pixel-watch-recorder.local"
    );
  }
  if (choice === "openai") {
    if (!env.OPENAI_API_KEY) {
      throw new Error(
        "LLM_PROVIDER is set to 'openai' but OPENAI_API_KEY secret is not configured."
      );
    }
    return new OpenAiLlmProvider(
      env.OPENAI_API_KEY,
      env.OPENAI_LLM_MODEL || "gpt-4o-mini"
    );
  }
  if (!env.ANTHROPIC_API_KEY) {
    throw new Error(
      "LLM_PROVIDER is set to 'anthropic' but ANTHROPIC_API_KEY secret is not configured."
    );
  }
  return new AnthropicLlmProvider(
    env.ANTHROPIC_API_KEY,
    env.ANTHROPIC_MODEL || "claude-sonnet-4-20250514"
  );
}

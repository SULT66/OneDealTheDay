import { appCopy } from "../src/i18n-app";

/**
 * Thin client for the backend's real AI shopping assistant.
 *
 * Delia used to be a local rule-based keyword filter over a static index.
 * She now asks the actual OpenAI-backed assistant (via the same-origin
 * `/api/shopping-assistant` proxy — see app/api/shopping-assistant/route.ts
 * for why a proxy is needed) and renders whatever it comes back with. All the
 * understanding — parsing a budget, a category, "well rated", a comparison —
 * happens server-side now; this file just types the contract and calls it.
 */

export type DeliaRecommendation = {
  bundle_component?: string;
  shipping_cost?: number | null;
  price_confirmed?: boolean;
  offer_verified?: boolean;
  title: string;
  pack_count?: number | null;
  unit_price_value?: number | null;
  quantity_label?: string;
  original_offer?: boolean;
  retailer: string;
  /** Backend-formatted price string — often empty; fall back to `price_value`. */
  price: string;
  price_value: number | null;
  currency: string;
  badge: string;
  reason: string;
  url: string;
  action_label: string;
  source_type: "catalog" | "web";
  /* A path on this site that leads to `url`, signed by the server. Empty for
     catalog results, which reach their own page instead. */
  click_url?: string;
  image_url: string;
  catalog_product_id: number | null;
  /* The backend sends the same evidence it shows on a deal page with every
     recommendation. None of it was declared here, so the card could not show
     any of it and a shopper had to open the retailer to learn anything beyond
     a price. Optional because a live web result carries far less of it than a
     verified catalog product: score, rating and the delivery terms are only
     ever populated for the latter. */
  score?: number | null;
  rating?: number | null;
  reviews?: number;
  delivery?: string;
  returns?: string;
  availability?: string;
  total_price?: number | null;
  in_catalog?: boolean;
  /* Which offer this is within the shortlist. The backend has worked this out
     all along and nothing was reading it, so a shopper scanning six shops had
     no idea which one Delia would take or which one was simply cheapest. */
  position_role?: "original_offer" | "best_overall" | "cheaper_option" | "lowest_price" | "lowest_used_price" | "alternative";
  /* Delia's pick that also happens to be the cheapest: one card, two labels. */
  lowest_price?: boolean;
  /* The lowest price among new stock only, because something second-hand on
     the list costs less. The label has to say so to be true. */
  lowest_new?: boolean;
  /* Not new, and which kind: they are different promises. Never the lowest
     price unless the shopper asked for it. */
  condition?: "refurbished" | "pre_owned" | "open_box";
  /* Why she would take this one, in a line. Only on her pick. */
  pick_reason?: string;
  /* What differs from what was asked, or is worth knowing before clicking:
     "Digital edition, not disc". */
  note?: string;
  /* The same product at other shops, folded into this card by the backend's
     duplicate check rather than shown as a second product. */
  other_offers?: {
    retailer: string;
    quantity_note?: string;
    offer_verified?: boolean;
    price?: string;
    price_value?: number | null;
    currency?: string;
    url: string;
    click_url?: string;
    in_catalog?: boolean;
  }[];
};

export type DeliaComparisonRow = {
  catalog_product_id: number | null;
  recommendation_index: number;
  best_for: string;
  strengths: string[];
  drawbacks: string[];
};

export type DeliaClarificationPrompt = {
  question: string;
  options: string[];
};

export type DeliaResult = {
  bundle?: {
    title: string;
    budget: number;
    currency: string;
    complete: boolean;
    item_subtotal?: number;
    known_shipping?: number;
    known_total?: number;
    shipping_complete?: boolean;
    offers_confirmed?: boolean;
    missing: string[];
  };
  linkedProduct?: {title: string; url: string; price_value: number | null; currency: string | null; availability?: string};
  /** Catalogue facts survived, but the external comparison did not finish. */
  partial?: boolean;
  transcript: string;
  message: string;
  /* Whether `message` is Delia's own sentence or the plain template. Absent on
     answers stored before this existed. */
  messageSource?: "delia" | "template";
  /* An answer about products already shown rather than a new search. It
     carries no cards: the list it talks about is the one above it. */
  turnKind?: "discussion";
  referencedPositions?: number[];
  resultState: "exact_matches" | "closest_alternatives" | "no_match";
  followUp: string;
  recommendations: DeliaRecommendation[];
  /**
   * Real product pages the backend found and vouched for, but whose price it
   * could not confirm in the retailer's own currency. They carry a title, a
   * retailer, a direct link and a photo, so they are worth showing — flagged
   * as "check the price at the retailer" rather than hidden, which is what
   * used to happen and read as "she found nothing".
   */
  partialOffers: DeliaRecommendation[];
  comparisonNotes: string[];
  comparison: DeliaComparisonRow[];
  /** True when Delia asked something before searching, so the panel can offer
   *  a way past it. */
  canSkipClarification?: boolean;
  /** Set when the backend needs more detail before it can search — the
   * `message` is only the lead-in sentence ("Let me clarify two things:"),
   * the actual questions live here. `clarificationPrompts` carries tappable
   * answer options when the backend has them; `clarifyingQuestions` is the
   * plain-text fallback. */
  clarifyingQuestions: string[];
  clarificationPrompts: DeliaClarificationPrompt[];
  /**
   * The backend's structured read of what this conversation is shopping for:
   * product type, brand, budget, size, audience. It hands this back on every
   * reply and accepts it again on the next request, so the thread keeps its
   * subject instead of being re-guessed from raw text each turn. Treated as
   * opaque here on purpose — it is the backend's shape, and the client only
   * has to carry it faithfully.
   */
  shoppingMission: unknown;
};

export type DeliaTurn = { role: "user" | "assistant"; content: string };

/**
 * A milestone the search has actually reached.
 *
 * The panel used to fill a thirty second wait with labels on a timer:
 * "Searching the shops" at four seconds whether or not anything had been
 * searched. These come from the server as they happen, so the wait shows what
 * is true rather than what the clock guessed.
 */
export type DeliaProgress = {
  stage: "understood" | "catalog" | "searching" | "checking";
  at: number;
  product?: string;
  budget_max?: number | null;
  currency?: string;
  found?: number;
  shops?: number;
};

/**
 * The reply text field is `message`, not `answer` — confirmed against the
 * live backend rather than assumed from source, since the two disagreed.
 */
type AssistantResponse = {
  bundle?: DeliaResult["bundle"];
  linked_product?: DeliaResult["linkedProduct"];
  partial?: boolean;
  message?: string;
  message_source?: "delia" | "template";
  turn_kind?: "discussion";
  referenced_positions?: number[];
  result_state?: DeliaResult["resultState"];
  follow_up?: string;
  recommendations?: DeliaRecommendation[];
  partial_offers?: DeliaRecommendation[];
  comparison_notes?: string[];
  comparison?: DeliaComparisonRow[];
  clarifying_questions?: string[];
  clarification_prompts?: DeliaClarificationPrompt[];
  can_skip_clarification?: boolean;
  shopping_mission?: unknown;
};

export class DeliaError extends Error {}

/** What the panel tells Delia about a product on screen. No links: she talks
 *  about the list, she does not hand it back. */
export type DeliaShortlistItem = Pick<
  DeliaRecommendation,
  "title" | "retailer" | "price_value" | "currency" | "condition" | "position_role"
> & { other_offers: { retailer: string; price_value: number | null }[] };

/**
 * The list the shopper is looking at: the most recent answer that showed
 * products, in the order shown. A discussion answer has no cards of its own,
 * so a second "and why not the cheaper one?" still refers to the same list.
 */
export function shortlistFromTurns(turns: DeliaResult[]): DeliaShortlistItem[] {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const shown = [...turns[index].recommendations, ...turns[index].partialOffers];
    if (!shown.length) continue;
    return shown.slice(0, 8).map((item) => ({
      title: item.title,
      retailer: item.retailer,
      price_value: item.offer_verified === false ? null : item.price_value ?? null,
      currency: item.currency,
      condition: item.condition,
      position_role: item.position_role,
      other_offers: (item.other_offers || []).map((offer) => ({
        retailer: offer.retailer,
        price_value: offer.offer_verified === false ? null : offer.price_value ?? null,
      })),
    }));
  }
  return [];
}

export async function askAssistant(
  transcript: string,
  opts: {
    market: string;
    language?: string;
    history?: DeliaTurn[];
    /** Carried over from the previous reply. See `DeliaResult.shoppingMission`. */
    shoppingMission?: unknown;
    /** Sent by the "just show me options" button, so a broad request can be
     *  searched without answering anything first. */
    skipClarification?: boolean;
    /**
     * Which conversation this question belongs to.
     *
     * Without it the backend has nothing to append the exchange to and drops
     * it, which is exactly what happened: conversations were stored, listed
     * and reopenable, and not one was ever written, because the id stayed in
     * the panel and never reached the request.
     */
    conversationId?: string;
    /**
     * The catalogue product this question is about, when it was asked from
     * that product's own page.
     *
     * Without it the question had to carry the product's identity in words,
     * and the page seeded it with the full retailer title: "Is Power Bank
     * 20000mAh 45W Charging Portable External Battery Backup For Cell Phone a
     * good price?". Retailer titles are written for a search box, not by one,
     * and as a query that many terms matches nothing — so Delia answered that
     * no shop in the country sold it, about the listing on the page behind
     * her. The same product asked for in ordinary words came back first.
     */
    productId?: number | string;
    /**
     * The products the conversation is currently looking at, so "which one is
     * better?" is answered about them instead of starting a new search. See
     * `shortlistFromTurns`.
     */
    shortlist?: DeliaShortlistItem[];
    signal?: AbortSignal;
    onPreview?: (result:DeliaResult)=>void;
  },
  /*
   * Called as the search reaches each milestone. Optional, and the request
   * still works without it: a browser that cannot read a response as it
   * arrives gets the same answer, just with nothing to show during the wait.
   */
  onProgress?: (event: DeliaProgress) => void,
): Promise<DeliaResult> {
  // The server allows 58 seconds, including for product-page questions.
  const signal=AbortSignal.any([...(opts.signal?[opts.signal]:[]),AbortSignal.timeout(65000)]);
  opts={...opts,signal};
  if (onProgress) {
    const streamed = await askAssistantStreaming(transcript, opts, onProgress);
    if (streamed) return streamed;
  }
  const res = await fetch("/api/shopping-assistant", {
    signal,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: transcript,
      messages: opts.history,
      shopping_mission: opts.shoppingMission ?? undefined,
      market: opts.market,
      language: opts.language,
      skip_clarification: opts.skipClarification || undefined,
      conversation_id: opts.conversationId || undefined,
      product_id: opts.productId || undefined,
      shortlist: opts.shortlist?.length ? opts.shortlist : undefined,
    }),
  });

  const data = (await res.json().catch(() => ({}))) as AssistantResponse & {
    error?: string;
  };

  if (!res.ok) {
    throw new DeliaError(data.error || "Delia could not answer that. Try again.");
  }

  return toResult(transcript, data);
}

/**
 * The same question, over a connection that reports the working-out.
 *
 * Returns null rather than throwing when streaming is not available, so the
 * caller falls back to the plain request and the shopper still gets an answer.
 * A failure to narrate is not a failure to shop.
 *
 * Newline-delimited JSON because the question has to be POSTed, and
 * EventSource cannot post.
 */
async function askAssistantStreaming(
  transcript: string,
  opts: Parameters<typeof askAssistant>[1],
  onProgress: (event: DeliaProgress) => void,
): Promise<DeliaResult | null> {
  let response: Response;
  try {
    response = await fetch("/api/shopping-assistant/stream", {
      signal:opts.signal,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: transcript,
        messages: opts.history,
        shopping_mission: opts.shoppingMission ?? undefined,
        market: opts.market,
        language: opts.language,
        skip_clarification: opts.skipClarification || undefined,
        conversation_id: opts.conversationId || undefined,
        product_id: opts.productId || undefined,
        shortlist: opts.shortlist?.length ? opts.shortlist : undefined,
      }),
    });
  } catch(error) {
    if(opts.signal?.aborted)throw error;
    return null;
  }
  if ([404,405,501].includes(response.status)) return null;
  if (!response.ok || !response.body)throw new DeliaError("Delia could not answer that. Try again.");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result: DeliaResult | null = null;
  let preview: DeliaResult | null = null;
  let failure = "";

  const recoverPreview = () => {
    // Explicit cancellation must stay cancelled. A connection loss or client
    // deadline must not discard catalogue facts already shown to the shopper.
    if (opts.signal?.aborted && opts.signal.reason?.name !== "TimeoutError") return null;
    if (!preview?.recommendations.length) return null;
    const copy = appCopy as Record<string, Record<string, string>>;
    return {
      ...preview,
      partial: true,
      message: copy[opts.language || "en"]?.["app.delia.partial"] || copy.en["app.delia.partial"],
    };
  };

  /* Lines can be split across chunks, so only whole ones are parsed and the
     remainder waits for the next read. */
  const consume = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: { type?: string; result?: AssistantResponse; error?: string } & DeliaProgress;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (event.type === "progress") onProgress(event);
    if (event.type === "preview" && event.result) {
      preview = toResult(transcript, event.result);
      opts.onPreview?.(preview);
    }
    if (event.type === "result" && event.result) result = toResult(transcript, event.result);
    if (event.type === "error") failure = event.error || "Delia could not answer that. Try again.";
  };

  try { for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) consume(line);
    if(result)break;
  }
  consume(buffer);
  } catch (error) {
    const recovered = recoverPreview();
    if (recovered) return recovered;
    throw error;
  } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }

  if (failure || !result) {
    const recovered = recoverPreview();
    if (recovered) return recovered;
    throw new DeliaError(failure || "Delia could not finish that search. Try again.");
  }
  return result;
}

/**
 * One backend answer, in the shape the panel renders.
 *
 * Shared with the history loader on purpose: a conversation reopened from the
 * sidebar has to look and behave exactly like one that has just happened,
 * offers and clarification chips included. Two mappings would drift, and the
 * one nobody looks at would be the stored one.
 */
function toResult(transcript: string, data: AssistantResponse): DeliaResult {
  return {
    bundle: data.bundle,
    linkedProduct: data.linked_product,
    partial: Boolean(data.partial),
    transcript,
    message: (data.message || "").replace(/[\u2013\u2014]/g, "-"),
    messageSource: data.message_source,
    turnKind: data.turn_kind,
    referencedPositions: data.referenced_positions || [],
    resultState: data.result_state || "no_match",
    followUp: (data.follow_up || "").replace(/[\u2013\u2014]/g, "-"),
    recommendations: data.recommendations || [],
    partialOffers: data.partial_offers || [],
    comparisonNotes: data.comparison_notes || [],
    comparison: data.comparison || [],
    clarifyingQuestions: data.clarifying_questions || [],
    clarificationPrompts: data.clarification_prompts || [],
    /* Set when Delia asked before searching. The panel turns this into a way
       past the question, so a broad request is never a wall. */
    canSkipClarification: Boolean(data.can_skip_clarification),
    shoppingMission: data.shopping_mission ?? null,
  };
}

/** One past conversation, as the sidebar lists it. */
export type DeliaConversationSummary = {
  id: number;
  conversation_key: string;
  title: string;
  market: string;
  updated_at: string;
  questions: number;
  /* Present only in search results: the words around the match, when the match
     was in the conversation rather than in its title. */
  snippet?: string;
};

/**
 * The shopper's past conversations, newest first.
 *
 * Returns nothing for a visitor with no account rather than throwing: not
 * being signed in is the ordinary case, not a failure, and the sidebar simply
 * has nothing to show.
 *
 * With a query, only the conversations that mention it — in the title or
 * anywhere in what was said.
 */
export async function listConversations(query = ""): Promise<DeliaConversationSummary[]> {
  const term = query.trim();
  const url = term ? `/api/delia/conversations?q=${encodeURIComponent(term)}` : "/api/delia/conversations";
  const res = await fetch(url).catch(() => null);
  if (!res || !res.ok) return [];
  const data = (await res.json().catch(() => ({}))) as {
    conversations?: DeliaConversationSummary[];
  };
  return data.conversations || [];
}

/**
 * Reopens a conversation as a list of turns.
 *
 * Messages are stored one per row, alternating question and answer. They are
 * paired back up here: a question with no answer after it is dropped, since a
 * turn the shopper cannot see the reply to is worse than a shorter history.
 */
export async function loadConversation(
  id: number,
): Promise<{ key: string; turns: DeliaResult[] } | null> {
  const res = await fetch(`/api/delia/conversations/${id}`).catch(() => null);
  if (!res || !res.ok) return null;
  const data = (await res.json().catch(() => ({}))) as {
    conversation?: { conversation_key?: string };
    messages?: { role: string; content: string; answer: AssistantResponse | null }[];
  };
  const messages = data.messages || [];
  const turns: DeliaResult[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "user") continue;
    const reply = messages[index + 1];
    if (!reply || reply.role !== "assistant") continue;
    turns.push(
      reply.answer
        ? toResult(message.content, reply.answer)
        : /* The answer was too large to keep whole. Its prose survived, so the
             conversation still reads; the offers in it did not. */
          toResult(message.content, { message: reply.content }),
    );
  }
  return { key: data.conversation?.conversation_key || "", turns };
}

export async function deleteConversation(id: number): Promise<boolean> {
  const res = await fetch(`/api/delia/conversations/${id}`, { method: "DELETE" }).catch(() => null);
  return Boolean(res && res.ok);
}

export async function checkAssistantAvailable(): Promise<boolean> {
  try {
    const res = await fetch("/api/shopping-assistant/status");
    if (!res.ok) return false;
    const data = (await res.json()) as { available?: boolean };
    return Boolean(data.available);
  } catch {
    return false;
  }
}

export type DeliaFeedbackType = "helpful" | "not_helpful" | "wrong_price";

export async function sendFeedback(opts: {
  feedbackType: DeliaFeedbackType;
  conversationId: string;
  messageId: string;
  market: string;
}): Promise<void> {
  try {
    await fetch("/api/shopping-assistant/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        feedback_type: opts.feedbackType,
        conversation_id: opts.conversationId,
        message_id: opts.messageId,
        market: opts.market,
      }),
    });
  } catch {
    // Feedback is a nicety; a failed beacon shouldn't surface as an error.
  }
}

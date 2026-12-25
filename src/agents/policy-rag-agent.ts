import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { tokyoNowParts } from "../domain/availability.js";
import type { PolicyChunk, PolicySearchResult } from "../domain/types.js";
import type { GateCarryMcpClient } from "../mcp/client.js";
import type { ExecutionTrace } from "../domain/execution-trace.js";
import { expandPolicySearchTerms } from "../providers/policy-generation.js";
import { generatePolicyExplanation } from "../providers/policy-generation.js";

type PolicyScope = { airportCode?: string; asOfDate?: string };
type PolicyIndex = { fingerprint: string; chunks: PolicyChunk[] };

const minimumEvidenceScore = 3;
let cachedIndex: PolicyIndex | undefined;
let indexLoad: Promise<PolicyIndex> | undefined;

function metadataOf(frontmatter: string): Record<string, string> {
  return Object.fromEntries(frontmatter.split(/\r?\n/).map(line => {
    const separator = line.indexOf(":");
    return separator < 0 ? ["", ""] : [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
  }).filter(([key]) => key));
}

function airportCodes(value: string): string[] {
  return [...new Set(value.match(/\b[A-Z]{3}\b/g) ?? [])];
}

async function loadChunks(): Promise<PolicyIndex> {
  const directory = join(process.cwd(), "knowledge", "policies");
  const files = (await readdir(directory)).filter(file => file.endsWith(".md")).sort();
  const sources = await Promise.all(files.map(async file => ({ file, raw: await readFile(join(directory, file), "utf8") })));
  const fingerprint = createHash("sha256").update(sources.map(source => source.file + "\0" + source.raw).join("\0")).digest("hex");
  if (cachedIndex?.fingerprint === fingerprint) return cachedIndex;
  if (indexLoad) return indexLoad;

  indexLoad = (async () => {
    const chunks: PolicyChunk[] = [];
    for (const { file, raw } of sources) {
      const frontmatter = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
      const metadata = metadataOf(frontmatter?.[1] ?? "");
      const markdown = frontmatter ? raw.slice(frontmatter[0].length) : raw;
      let section = "Introduction";
      let lines: string[] = [];
      const flush = () => {
        const text = lines.join("\n").trim();
        if (text) chunks.push({
          source: basename(file),
          policyVersion: metadata.policyVersion ?? "unspecified",
          airportOrServiceArea: metadata.airportOrServiceArea ?? "unspecified",
          airportCodes: airportCodes(metadata.airportOrServiceArea ?? ""),
          effectiveDate: metadata.effectiveDate ?? "unspecified",
          effectiveUntil: metadata.effectiveUntil ?? metadata.expiryDate ?? "unspecified",
          accessClassification: metadata.accessClassification ?? "public",
          section, text, score: 0
        });
        lines = [];
      };
      for (const line of markdown.split(/\r?\n/)) {
        if (line.startsWith("## ")) { flush(); section = line.slice(3).trim(); }
        else if (!line.startsWith("# ")) lines.push(line);
      }
      flush();
    }
    const index = { fingerprint, chunks };
    cachedIndex = index;
    return index;
  })();
  try {
    return await indexLoad;
  } finally {
    indexLoad = undefined;
  }
}

function terms(value: string): string[] {
  return [...new Set(value.toLowerCase().match(/[a-z0-9]+/g) ?? [])].filter(term => term.length > 2);
}

function expandedTerms(query: string): string[] {
  const synonyms: Record<string, string[]> = {
    pack: ["baggage", "items", "restricted", "fragile"],
    packing: ["baggage", "items", "restricted", "fragile"],
    carry: ["baggage", "items", "restricted"],
    medicine: ["medication"],
    jewelry: ["valuables"],
    jewellery: ["valuables"]
  };
  const original = terms(query);
  return [...new Set([...original, ...original.flatMap(term => synonyms[term] ?? [])])];
}

function isApplicable(chunk: PolicyChunk, scope: Required<PolicyScope>): boolean {
  if (scope.airportCode && chunk.airportCodes.length && !chunk.airportCodes.includes(scope.airportCode)) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(chunk.effectiveDate) && chunk.effectiveDate > scope.asOfDate) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(chunk.effectiveUntil) && chunk.effectiveUntil < scope.asOfDate) return false;
  return true;
}

function sectionRevisions(chunks: PolicyChunk[], airportCode: string): PolicyChunk[] {
  const grouped = new Map<string, PolicyChunk[]>();
  for (const chunk of chunks) {
    const group = grouped.get(chunk.section.toLowerCase()) ?? [];
    group.push(chunk);
    grouped.set(chunk.section.toLowerCase(), group);
  }
  return [...grouped.values()].flatMap(group => {
    const airportSpecific = airportCode && group.some(chunk => chunk.airportCodes.length > 0)
      ? group.filter(chunk => chunk.airportCodes.length > 0)
      : group;
    const latestDate = airportSpecific.reduce((latest, chunk) =>
      /^\d{4}-\d{2}-\d{2}$/.test(chunk.effectiveDate) && chunk.effectiveDate > latest ? chunk.effectiveDate : latest, "");
    return latestDate ? airportSpecific.filter(chunk => chunk.effectiveDate === latestDate) : airportSpecific;
  });
}

function conflicts(chunks: PolicyChunk[]): PolicyChunk[] {
  const grouped = new Map<string, PolicyChunk[]>();
  for (const chunk of chunks) {
    const group = grouped.get(chunk.section.toLowerCase()) ?? [];
    group.push(chunk);
    grouped.set(chunk.section.toLowerCase(), group);
  }
  return [...grouped.values()].flatMap(group => {
    const contradictory = new Map<string, PolicyChunk>();
    for (let left = 0; left < group.length; left += 1) {
      for (let right = left + 1; right < group.length; right += 1) {
        const a = group[left];
        const b = group[right];
        const aRules = policyConstraints(a.text);
        const bRules = policyConstraints(b.text);
        const sharedUnits = [...aRules.keys()].filter(unit => bRules.has(unit));
        const differentRule = sharedUnits.some(unit => aRules.get(unit) !== bRules.get(unit));
        const oppositePermission = (prohibits(a.text) && permits(b.text)) || (prohibits(b.text) && permits(a.text));
        if (differentRule || oppositePermission) {
          contradictory.set(a.source + "\n" + a.text.trim(), a);
          contradictory.set(b.source + "\n" + b.text.trim(), b);
        }
      }
    }
    return [...contradictory.values()];
  });
}

function policyConstraints(text: string): Map<string, string> {
  const rules = new Map<string, string>();
  const pattern = /\b(no more than|maximum(?: of)?|up to|at least|minimum(?: of)?|within|needs? a|requires?)\s+(\d+(?:\.\d+)?)\s*(bags?|kg|hours?|days?|minutes?)\b/gi;
  for (const match of text.matchAll(pattern)) {
    const directive = match[1].toLowerCase().replace(/\s+/g, " ");
    const direction = /no more than|maximum|up to|within/.test(directive) ? "maximum" : "minimum";
    const unit = match[3].toLowerCase().replace(/s$/, "");
    rules.set(unit, `${direction}:${match[2]}`);
  }
  return rules;
}

function prohibits(text: string): boolean {
  return /\b(?:do not|must not|may not|prohibited|not permitted)\b/i.test(text);
}

function permits(text: string): boolean {
  return /\b(?:may be accepted|permitted|allowed|can be accepted)\b/i.test(text);
}

export async function searchPolicies(query: string, limit = 3, requestedScope: PolicyScope = {}, additionalTerms: string[] = []): Promise<PolicySearchResult> {
  const queryTerms = [...new Set([...expandedTerms(query), ...expandedTerms(additionalTerms.join(" "))])];
  const scope = {
    airportCode: requestedScope.airportCode?.toUpperCase() ?? "",
    asOfDate: requestedScope.asOfDate ?? tokyoNowParts().date
  };
  if (!queryTerms.length) {
    return { status: "INSUFFICIENT_EVIDENCE", reason: "The query has no searchable policy terms.", passages: [] };
  }

  const { chunks } = await loadChunks();
  const ranked = chunks.filter(chunk => isApplicable(chunk, scope)).map(chunk => {
    const body = terms(chunk.text);
    const heading = terms(chunk.section);
    const score = queryTerms.reduce((sum, term) =>
      sum + (heading.includes(term) ? 3 : 0) + Math.min(3, body.filter(word => word === term).length), 0);
    return { ...chunk, score };
  }).filter(chunk => chunk.score > 0).sort((a, b) => b.score - a.score);

  const applicable = sectionRevisions(ranked, scope.airportCode);
  const strong = applicable.filter(chunk => chunk.score >= minimumEvidenceScore);
  if (!strong.length) {
    return {
      status: "INSUFFICIENT_EVIDENCE",
      reason: ranked.length
        ? "Matching passages were too weak to support a policy answer."
        : "No policy passage matched this airport and effective date.",
      passages: ranked.slice(0, limit)
    };
  }

  const conflictingPassages = conflicts(strong);
  if (conflictingPassages.length) {
    return {
      status: "CONTRADICTORY",
      reason: "Multiple applicable passages for the same policy section disagree. A reviewer must resolve the policy versions.",
      passages: conflictingPassages.sort((a, b) => b.score - a.score).slice(0, limit)
    };
  }

  return { status: "SUFFICIENT", passages: strong.slice(0, limit) };
}

export class PolicyRagAgent {
  constructor(private readonly mcp: GateCarryMcpClient) {}

  async explain(question: string, evidence: PolicySearchResult, trace?: ExecutionTrace) {
    const sources = evidence.passages.map((passage, index) =>
      "[P" + (index + 1) + "] " + passage.source + " · " + passage.section +
      " · version " + passage.policyVersion + " · " + passage.airportOrServiceArea +
      " · effective " + passage.effectiveDate + "\n" + passage.text
    ).join("\n\n");
    if (evidence.status !== "SUFFICIENT") {
      const response = evidence.status === "CONTRADICTORY"
        ? "Insufficient evidence: applicable policy passages conflict. " + (evidence.reason ?? "") + "\n\n" + sources
        : "Insufficient evidence: " + (evidence.reason ?? "No sufficiently relevant policy passage was found.");
      return { mode: "ABSTAINED" as const, response };
    }
    try {
      const generated = await generatePolicyExplanation(question, evidence.passages, trace);
      if (generated.answer.status === "INSUFFICIENT_EVIDENCE") {
        return {
          mode: "ABSTAINED" as const,
          provider: generated.provider,
          model: generated.model,
          response: "Insufficient evidence: the retrieved passages do not establish an answer to that question."
        };
      }
      const claims = generated.answer.claims.map(claim =>
        claim.text + " [" + [...new Set(claim.evidence.map(citation => citation.passageId))].join(", ") + "]"
      ).join("\n\n");
      return {
        mode: "MODEL" as const,
        provider: generated.provider,
        model: generated.model,
        response: claims + "\n\nSupporting policy passages:\n" + sources,
        claims: generated.answer.claims
      };
    } catch (error) {
      trace?.add({
        handler: "Policy & RAG Agent",
        action: "Fall back to cited policy passages",
        status: "failed",
        input: { reason: error instanceof Error ? error.message : "Policy model explanation failed." },
        output: "Model explanation was unavailable or failed citation checks; returning retrieved passages without a generated interpretation.",
        forwardedTo: "Request & Trip Agent"
      });
      return {
        mode: "EXTRACTIVE" as const,
        response: "The model explanation is unavailable; here are the applicable policy passages:\n\n" + sources
      };
    }
  }

  async retrieve(query: string, limit = 3, trace?: ExecutionTrace, scope: PolicyScope = {}): Promise<PolicySearchResult> {
    let expansionTerms: string[] = [];
    try {
      expansionTerms = await expandPolicySearchTerms(query, scope, trace);
    } catch (error) {
      trace?.add({ handler: "Policy & RAG Agent", action: "Use original query after expansion failure", status: "failed", input: { reason: error instanceof Error ? error.message : "Query expansion failed." }, output: "Proceeding with the original query and deterministic lexical retrieval.", forwardedTo: "MCP Client" });
    }
    const arguments_ = { query, limit, ...scope, expansionTerms };
    trace?.add({ handler: "Policy & RAG Agent", action: "Build airport/date-scoped hybrid query", input: arguments_, output: "Combining the original query with optional model-expanded terms, then applying deterministic filters and scoring.", forwardedTo: "MCP Client", forwardedInput: { toolName: "search_baggage_policies", arguments: arguments_ } });
    const result = await this.mcp.call<PolicySearchResult>("search_baggage_policies", arguments_, trace, "Policy & RAG Agent");
    trace?.add({ handler: "Policy & RAG Agent", action: "Return evidence-qualified passages", input: { status: result.status, reason: result.reason }, output: result.passages.map(({ source, section, policyVersion, airportOrServiceArea, effectiveDate, effectiveUntil, accessClassification, score }) => ({ source, section, policyVersion, airportOrServiceArea, effectiveDate, effectiveUntil, accessClassification, score })), forwardedTo: "Request & Trip Agent / UI", forwardedInput: result });
    return result;
  }
}

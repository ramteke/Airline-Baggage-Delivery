import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { PolicyChunk } from "../domain/types.js";
import type { GateCarryMcpClient } from "../mcp/client.js";
import type { ExecutionTrace } from "../domain/execution-trace.js";

let cached: PolicyChunk[] | undefined;

async function loadChunks(): Promise<PolicyChunk[]> {
  if (cached) return cached;
  const directory = join(process.cwd(), "knowledge", "policies");
  const files = (await readdir(directory)).filter(file => file.endsWith(".md"));
  const chunks: PolicyChunk[] = [];
  for (const file of files) {
    const raw = await readFile(join(directory, file), "utf8");
    const frontmatter = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
    const metadata = Object.fromEntries((frontmatter?.[1] ?? "").split(/\r?\n/).map(line => {
      const separator = line.indexOf(":");
      return separator < 0 ? ["", ""] : [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
    }).filter(([key]) => key));
    const markdown = frontmatter ? raw.slice(frontmatter[0].length) : raw;
    let section = "Introduction";
    let lines: string[] = [];
    const flush = () => {
      const text = lines.join("\n").trim();
      if (text) chunks.push({
        source: basename(file),
        policyVersion: metadata.policyVersion ?? "unspecified",
        airportOrServiceArea: metadata.airportOrServiceArea ?? "unspecified",
        effectiveDate: metadata.effectiveDate ?? "unspecified",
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
  cached = chunks;
  return chunks;
}

function terms(value: string): string[] {
  return [...new Set(value.toLowerCase().match(/[a-z0-9]+/g) ?? [])].filter(term => term.length > 2);
}

export async function searchPolicies(query: string, limit = 3): Promise<PolicyChunk[]> {
  const queryTerms = terms(query);
  if (!queryTerms.length) return [];
  const chunks = await loadChunks();
  return chunks.map(chunk => {
    const body = terms(chunk.text);
    const heading = terms(chunk.section);
    const score = queryTerms.reduce((sum, term) => sum + (heading.includes(term) ? 3 : 0) + Math.min(3, body.filter(word => word === term).length), 0);
    return { ...chunk, score };
  }).filter(chunk => chunk.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
}

export class PolicyRagAgent {
  constructor(private readonly mcp: GateCarryMcpClient) {}
  async retrieve(query: string, limit = 3, trace?: ExecutionTrace): Promise<PolicyChunk[]> {
    trace?.add({ handler: "Policy & RAG Agent", action: "Build weighted lexical query", input: { query, limit }, output: "Searching local Markdown policy chunks; no embeddings or live capacity facts are used.", forwardedTo: "MCP Client", forwardedInput: { toolName: "search_baggage_policies", arguments: { query, limit } } });
    const passages = await this.mcp.call<PolicyChunk[]>("search_baggage_policies", { query, limit }, trace, "Policy & RAG Agent");
    trace?.add({ handler: "Policy & RAG Agent", action: "Select supporting passages", input: passages, output: passages.map(({ source, section, policyVersion, airportOrServiceArea, effectiveDate, accessClassification, score }) => ({ source, section, policyVersion, airportOrServiceArea, effectiveDate, accessClassification, score })), forwardedTo: "Request & Trip Agent / UI", forwardedInput: passages });
    return passages;
  }
}

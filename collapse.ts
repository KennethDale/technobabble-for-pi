/**
 * Collapse: folds tool calls (shell, MCP, codemode, reads...) to one line each,
 * like pi's "Thinking..." fold:  ▸ ✓ bash  checking the container logs · 3.0s
 * Each thinking block gets its own line too — the few-word intent, since the
 * calls after it are its result:  ▸ Thinking... planning the redeploy of the app container
 * A cheap model writes those intents; until one arrives the block's title or
 * first sentence shows. Rows sit tight together — no blank lines between them —
 * and what each label cost goes to the ledger behind /quota. Click a row to
 * open or close just that one; ctrl+o
 * opens or closes them all. Failed calls add one red line with the error.
 * `/collapse [on|off]` switches the behaviour.
 */
import { AssistantMessageComponent, type ExtensionAPI, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Box, Container, Text, visibleWidth } from "@earendil-works/pi-tui";

/** false = thinking streams in pi's own block (hideThinkingBlock: false) instead of a one-line intent row. */
const FOLD_THINKING = true;

/** Tools whose output the user needs to see in the thread. */
const EXEMPT = new Set(["questionnaire"]);

const oneLine = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();

function argSummary(args: any): string {
	if (!args || typeof args !== "object") return "";
	const pick = args.command ?? args.path ?? args.file_path ?? args.pattern ?? args.url ?? args.query ?? args.task;
	if (pick) return (args.agent ? `${args.agent}: ` : "") + oneLine(pick);
	if (typeof args.code === "string") {
		// codemode: lead with the tools it calls, then its first comment/line.
		const names = [...new Set([...args.code.matchAll(/tools\.([\w]+)\(/g)].map((m: RegExpMatchArray) => m[1]))];
		const first = oneLine(args.code.split("\n").find((l: string) => l.trim() && !l.trim().startsWith("// @options")) ?? "");
		return names.length ? `${names.join(", ")} · ${first}` : first;
	}
	return oneLine(Object.values(args).find((v: unknown) => typeof v === "string"));
}

const fmtDur = (ms: number) => (ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`);

/** mcp__browse__navigate -> browse › navigate */
const label = (name: string) => {
	const m = name.match(/^mcp__(.+?)__(.+)$/);
	return m ? `${m[1]} › ${m[2]}` : name;
};

/** A read of SKILL.md, or a script run from a skills/<name>/ dir, is shown as that skill. */
function skillOf(toolName: string, args: any): string | undefined {
	if (toolName !== "read" && toolName !== "bash") return undefined;
	const m = `${args?.path ?? args?.file_path ?? ""} ${args?.command ?? ""}`.match(/skills\/([\w.-]+)\/(SKILL\.md|scripts\/([\w./-]+))?/);
	if (!m) return undefined;
	return m[2] === "SKILL.md" ? `${m[1]} (load)` : m[3] ? `${m[1]}: ${m[3]}` : m[1];
}

/** A leading all-caps stock phrase ("ALERT. ALERT.", "SCANNING.") and the rest of the line. */
const CAPS_ON = "\x1b[1;38;5;178m"; // thinking rows: bold deep yellow
const CAPS_ON_TOOL = "\x1b[1;38;5;37m"; // tool rows: bold teal
const CAPS_OFF = "\x1b[22;39m";
function styled(t: string, base: (s: string) => string, on = CAPS_ON): string {
	const m = t.match(/^((?:[A-Z][A-Z0-9'&,!?.:-]*(?=\s|$)\s*)+)/);
	if (!m || m[1].trim().length < 3) return base(t);
	const caps = m[1].trimEnd();
	const trail = m[1].slice(caps.length);
	const rest = t.slice(m[1].length);
	return on + caps + CAPS_OFF + trail + (rest ? base(rest) : "");
}

/** Fit `s` into `max` columns from the left only (a stopgap until the AI intent arrives). */
function cut(s: string, max: number): string {
	if (max <= 0) return "";
	return s.length <= max ? s : s.slice(0, max - 1) + "…";
}


// ---- AI intents: a cheap model writes the few-word goal shown on each row ---------------------
// Falls back to the plain-text gist until (or unless) the intent arrives. Intents are cached on
// disk so resumed sessions don't pay again.
const AI_MODEL: [string, string] = ["opencode-go", "deepseek-v4.1-flash"]; // alt: ["opencode-go", "glm-5.3-flash"]
const CACHE_FILE = join(homedir(), ".pi/agent/collapse-labels.json");
const LEDGER = join(homedir(), ".pi/agent/go-bg-usage.jsonl"); // shared with quota.ts
const SYSTEM =
	"You write ultra-short activity-log labels for a coding agent, in a Star Trek engineering-console tone, but grounded in what is really happening. " +
	"Reply with ONLY the label: a short capitalised console phrase ending in a full stop that uses the real technical terms of the task " +
	"(container, logs, config, disk, port, service, query, cache, build, tunnel...) with a Trek-style verb or noun (scanning, analysing, rerouting, recalibrating, diagnostic, subroutine, telemetry, sensor sweep), " +
	"then a plain 3 to 8 word statement of exactly what the call does. The phrase must describe the actual work; never invent fictional systems like deflectors, warp cores or tachyons. " +
	"Examples for flavour only: 'RUNNING A DIAGNOSTIC ON THE CONTAINER LOGS. checking why a service restarts', 'SCANNING DISK TELEMETRY. checking usage on the server', " +
	"'RECALIBRATING THE CONFIG. editing the nginx proxy settings'. No quotes, no markdown.";
const THINK_SYSTEM =
	"You write one-line activity-log summaries of a coding agent's private reasoning, in a Star Trek engineering-console tone grounded in what is really being worked out. Format: a 2 to 6 word capitalised console aside ending in a full stop, " +
	"then the summary. The aside uses the real technical terms of the problem with a Trek-style verb or noun, and says what the agent is actually doing " +
	"(flavour only: 'ANALYSING THE FAILING HEALTHCHECK.', 'CORRELATING LOG TELEMETRY.', 'RUNNING A DIAGNOSTIC ON THE COMPOSE FILE.', 'ROUTING AROUND THE PORT CONFLICT.', 'ANOMALY IN THE CACHE LAYER.'). Never invent fictional systems (no deflectors, warp cores, tachyons). Make a fresh, apt one each time. " +
	"The summary after it stays plain and uses conversational deletion: drop subjects, articles and auxiliary verbs the way people " +
	"talk or jot notes ('Confirming gh installed. Scanning file for secrets before publishing. Leaving cache out.'). " +
	"Be specific and accurate: name the concrete things being decided, checked or planned, and end with the next step if the reasoning plans one. " +
	"Never use 'I', 'you' or 'the agent'. Reply with ONLY the result: 8 to 35 words, no quotes, no markdown.";
const KIND_HINT: Record<string, string> = {
	think: "Label what the agent is working out or deciding, from its private reasoning:\n\n",
	tool: "Label what this tool call is for, from its name and arguments:\n\n",
};
const labelCache = new Map<string, string>();
try {
	if (existsSync(CACHE_FILE)) for (const [k, v] of Object.entries(JSON.parse(readFileSync(CACHE_FILE, "utf8")))) labelCache.set(k, String(v));
} catch {}
let saveTimer: any;
const saveCache = () => {
	clearTimeout(saveTimer);
	saveTimer = setTimeout(() => {
		try {
			const all = [...labelCache.entries()].slice(-3000);
			writeFileSync(CACHE_FILE, JSON.stringify(Object.fromEntries(all)), { mode: 0o600 });
		} catch {}
	}, 2000);
};

/** Very short gist of a thinking block: its **title** if it has one, else its first sentence. */
function thinkingGist(text: string): string {
	const lines = text.split("\n").map((l: string) => l.trim()).filter(Boolean);
	if (!lines.length) return "";
	const title = lines[0].match(/^\*\*(.+?)\*\*$/);
	let g = title ? title[1] : lines[0].split(/(?<=[.!?:])\s/)[0];
	g = g.replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim();
	return g;
}

const resultText = (result: any): string =>
	(result?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");

export default function (pi: ExtensionAPI) {
	let collapsed = true;

	// Every "Thinking..." block gets its own row, because the calls after it are its result:
	//   ▸ Thinking... planning the redeploy of the app container
	// Done on the chat container's render, not by editing pi's children, so pi's own bookkeeping
	// is untouched; every line we drop is mirrored in mouse handling.
	// pi's prototypes outlive /reload: keep the pristine methods once and re-patch from them.
	const G = globalThis as any;
	G.__collapseOn = collapsed;
	const tproto: any = ToolExecutionComponent.prototype;
	const aproto: any = AssistantMessageComponent.prototype;
	const ContainerProto: any = Object.getPrototypeOf(tproto); // pi-tui's Container, same instance pi uses
	// Undo patches from earlier versions of this extension.
	if (tproto.__collapseOrigRender) tproto.render = tproto.__collapseOrigRender;
	if (tproto.__collapseOrigMouse) tproto.handleMouse = tproto.__collapseOrigMouse;
	if (aproto.__collapseOrigRender) aproto.render = aproto.__collapseOrigRender;
	if (aproto.__collapseOrigUpdate) aproto.updateContent = aproto.__collapseOrigUpdate;

	let lastCtx: any;
	let lastTheme: any;
	for (const ev of ["session_start", "turn_start", "message_end"]) pi.on(ev as any, (_e: any, ctx: any) => { lastCtx = ctx; });


	// ---- AI intent requests (max 3 at once, newest first) ----------------------------------------
	let aiOn = true;
	let aiFails = 0;
	let lastInvalidate: (() => void) | undefined;
	const pending = new Set<string>();
	const queue: { key: string; kind: string; text: string; done?: () => void }[] = [];
	let running = 0;
	const pump = () => {
		while (running < 3 && queue.length) {
			const job = queue.pop()!;
			running++;
			void (async () => {
				try {
					const reg = lastCtx?.modelRegistry;
					const model = reg?.find(AI_MODEL[0], AI_MODEL[1]);
					if (!model) throw new Error("no model");
					const msg = await reg.streamSimple(
						model,
						{ systemPrompt: job.kind === "think" ? THINK_SYSTEM : SYSTEM, messages: [{ role: "user", content: [{ type: "text", text: KIND_HINT[job.kind] + job.text }], timestamp: Date.now() }] },
						// No `reasoning` option = thinking off. Headroom stays in case the model thinks anyway.
						// sessionId routes the request (Go wants x-opencode-session).
						{
							maxTokens: 300,
							signal: AbortSignal.timeout(20_000),
							sessionId: lastCtx?.sessionManager?.getSessionId?.(),
						},
					).result();
					const out = (msg.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join(" ");
					const label = oneLine(out.split("\n").find((l: string) => l.trim()) ?? "").replace(/^["'`]+|["'`.]+$/g, "").slice(0, job.kind === "think" ? 300 : 70);
					if (!label || msg.stopReason === "error") throw new Error(`empty (${msg.stopReason ?? "no text"}${msg.errorMessage ? `: ${msg.errorMessage}` : ""})`);
					labelCache.set(job.key, label);
					// What the label cost: pi's own session stats (footer, /session) plus the
					// shared background ledger behind /quota's Go plan estimate.
					try {
						const u: any = (msg as any).usage ?? {};
						const kind = job.kind === "think" ? "label.think" : "label.tool";
						const usage = {
							input: u.input ?? 0,
							output: u.output ?? 0,
							cacheRead: u.cacheRead ?? 0,
							cacheWrite: u.cacheWrite ?? 0,
							totalTokens: u.totalTokens ?? 0,
							cost: u.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						};
						pi.appendUsage({ kind, provider: AI_MODEL[0], model: AI_MODEL[1], usage, note: "collapse" });
						appendFileSync(
							LEDGER,
							JSON.stringify({ ts: Date.now(), kind, provider: AI_MODEL[0], model: AI_MODEL[1], tin: usage.input, tout: usage.output, tcr: usage.cacheRead, tcw: usage.cacheWrite, cost: usage.cost.total }) + "\n",
							{ mode: 0o600 },
						);
					} catch {}
					aiFails = 0;
					saveCache();
					job.done?.();
					lastInvalidate?.();
				} catch (err) {
					// Keep the last failure where it can be seen; five in a row turn the labeler off.
					try {
						writeFileSync(join(homedir(), ".pi/agent/collapse-labels.err.log"), `${new Date().toISOString()} ${job.kind} ${String((err as any)?.message ?? err)}\n`);
					} catch {}
					if (++aiFails >= 5) aiOn = false; // provider trouble: stop asking until /collapse ai on
				} finally {
					pending.delete(job.key);
					running--;
					pump();
				}
			})();
		}
	};
	/** The cached AI intent for `text`, or undefined (and a request is queued, `done` on arrival). */
	const aiIntent = (kind: string, text: string, done?: () => void): string | undefined => {
		const clean = text.trim().slice(0, 1200);
		// Even short calls want an intent: "pwd" reads as "showing the working directory".
		if (!aiOn || clean.length < 4) return undefined;
		const key = createHash("sha1").update(kind + "\0trek2" + "\0" + clean).digest("hex").slice(0, 20);
		const hit = labelCache.get(key);
		if (hit) return hit;
		if (!pending.has(key) && queue.length < 60) {
			pending.add(key);
			queue.push({ key, kind, text: clean, done });
			queueMicrotask(pump);
		}
		return undefined;
	};

	const isTool = (c: any): boolean => c instanceof ToolExecutionComponent;
	const isAsst = (c: any): boolean => c instanceof AssistantMessageComponent;
	const hasText = (c: any) => (c.lastMessage?.content ?? []).some((b: any) => b.type === "text" && b.text?.trim());

	/** One line per "Thinking..." block: its intent (AI once it lands, else the live gist).
	 *  Click it for pi's own fold of the full thinking; click the row's header again to fold it back. */
	const rowCache = new WeakMap<any, any>();
	const thinkingRow = (c: any) => {
		let w = rowCache.get(c);
		if (!w) {
			w = {
				c,
				open: false,
				trimmed: false,
				head(width: number): string[] {
					const msg = this.c.lastMessage;
					const text: string = (msg?.content ?? []).filter((b: any) => b.type === "thinking").map((b: any) => b.thinking).join("\n");
					const done = msg?.stopReason != null;
					// While the block streams its first sentence shows live; once it is done the AI
					// intent replaces it (and the row redraws when the intent arrives).
					const gist = (done ? aiIntent("think", text, () => this.c.invalidate?.()) : undefined) ?? thinkingGist(text);
					const th = lastTheme;
					const fg = (col: string, t: string) => (th ? th.fg(col, t) : t);
					const mark = ` ${fg("dim", this.open ? "▾" : "▸")}`;
					// The whole row is the heading for the calls that follow it, so it shares the
					// accent colour and stands out from the tool rows underneath. Wraps to 3 lines max.
					const st = (t: string) => (th ? th.italic(fg("accent", t)) : t);
					const sty = (t: string) => styled(t, st);
					const indent = "   ";
					const lead = visibleWidth(mark) + 1;
					const wrapped: string[] = [];
					let line = "";
					for (const w of gist.split(" ").filter(Boolean)) {
						const max = Math.max(10, width - 2 - (wrapped.length ? indent.length : lead));
						const next = line ? line + " " + w : w;
						if (!line || visibleWidth(next) <= max) line = next;
						else {
							wrapped.push(line);
							line = w;
						}
					}
					if (line) wrapped.push(line);
					const shown = wrapped.slice(0, 3);
					if (wrapped.length > 3) shown[2] = cut(shown[2] + " " + wrapped[3], width - 2 - indent.length);
					const out = shown.map((l, n) => (n ? indent : mark + " ") + sty(l));
					return out.length ? out : [mark];
				},
				headH: 1,
				render(width: number) {
					// Tight rows: no blank line above the header (the chat wrapper drops pi's
					// leading blank from the tool rows too). The header stays put when the row opens.
					const head = this.head(width);
					this.headH = head.length;
					if (!this.open) return head;
					// Opened: the block's own fold drops down under the header, indented in a box
					// like an opened tool call (no fill: on tool boxes the fill means success/error).
					const iw = Math.max(10, width - 6);
					// pi pads the block by a column each side, so it fills the box edge to edge.
					const lines: string[] = this.c.render(iw + 2);
					this.trimmed = lines.length > 0 && visibleWidth(lines[0]) === 0;
					const body = (this.trimmed ? lines.slice(1) : lines).map((l) => l.replace(/\x1b\]133;.\x07/g, ""));
					while (body.length && visibleWidth(body[body.length - 1]) === 0) body.pop();
					const th = lastTheme;
					const edge = (t: string) => (th ? th.fg("dim", t) : t);
					const bar = "─".repeat(iw + 2);
					return [
						...head,
						"  " + edge("┌" + bar + "┐"),
						...body.map((l) => "  " + edge("│") + l + " ".repeat(Math.max(0, iw + 2 - visibleWidth(l))) + edge("│")),
						"  " + edge("└" + bar + "┘"),
					];
				},
				handleMouse(event: any) {
					// Any line of the header (it can wrap to 3) opens or closes the row.
					if (event.type === "click" && event.button === "left" && event.y < this.headH) {
						this.open = !this.open;
						return { handled: true };
					}
					if (!this.open) return undefined;
					// Inside the box: the block's own fold, in its own coordinates (which count
					// the blank line dropped from it when trimmed).
					const up = this.headH + 1 - (this.trimmed ? 1 : 0);
					return this.c.handleMouse?.({ ...event, x: event.x - 3, y: event.y - up, height: event.height - up });
				},
				invalidate() {
					this.c.invalidate?.();
				},
			};
			rowCache.set(c, w);
		}
		return w;
	};

	/** A tool row without pi's leading blank line while it is folded; clicks shift with it. */
	const toolRows = new WeakMap<any, any>();
	const toolRow = (c: any) => {
		let w = toolRows.get(c);
		if (!w) {
			w = {
				c,
				trimmed: false,
				render(width: number) {
					const lines: string[] = this.c.render(width);
					this.trimmed = !!G.__collapseOn && lines.length > 0 && visibleWidth(lines[0]) === 0;
					return this.trimmed ? lines.slice(1) : lines;
				},
				handleMouse(event: any) {
					return this.c.handleMouse?.(this.trimmed ? { ...event, y: event.y + 1, height: event.height + 1 } : event);
				},
				invalidate() {
					this.c.invalidate?.();
				},
			};
			toolRows.set(c, w);
		}
		return w;
	};

	/** The chat's children with every thinking-only message replaced by its intent row
	 *  and every tool row stripped of its leading blank line. */
	G.__collapseVirtual = (children: any[]): any[] => {
		if (!G.__collapseOn) return children;
		const out: any[] = [];
		for (const c of children) {
			if (FOLD_THINKING && isAsst(c) && !hasText(c) && (c.lastMessage?.content ?? []).some((b: any) => b.type === "thinking" && b.thinking?.trim())) {
				out.push(thinkingRow(c));
				continue;
			}
			out.push(isTool(c) ? toolRow(c) : c);
		}
		return out;
	};

	// Find the chat container: the Container pi adds message and tool components to.
	ContainerProto.__collapseOrigAdd ??= ContainerProto.addChild;
	ContainerProto.addChild = function (this: any, child: any) {
		if (!this.__collapseVirt && (isTool(child) || isAsst(child))) {
			const chat = this;
			const virt = new Container();
			chat.__collapseVirt = virt;
			chat.render = function (width: number) {
				virt.children = G.__collapseVirtual ? G.__collapseVirtual(chat.children) : chat.children;
				return virt.render(width);
			};
			chat.handleMouse = function (event: any) {
				return virt.handleMouse(event);
			};
		}
		return ContainerProto.__collapseOrigAdd.call(this, child);
	};

	const boxed = (inner: any, theme: any, ctx: any) => {
		const bg = ctx.isPartial ? "toolPendingBg" : ctx.isError ? "toolErrorBg" : "toolSuccessBg";
		const box = new Box(ctx.outputPad ?? 1, 0, (t: string) => theme.bg(bg, t));
		box.addChild(inner);
		return box;
	};

	/** Expanded call: the inner content in an indented box, drawn as ┌─┐ │ │ └─┘ across the call and result parts.
	 *  part "top" draws the top edge, "bottom" the bottom edge; the fill colour keeps showing success/error. */
	const bordered = (inner: any, theme: any, ctx: any, part: "top" | "bottom", intro?: any) => {
		const bg = ctx.isPartial ? "toolPendingBg" : ctx.isError ? "toolErrorBg" : "toolSuccessBg";
		const edge = (t: string) => theme.fg("dim", t);
		return {
			inner,
			render(width: number) {
				const iw = Math.max(10, width - 6); // 2 indent + │ + space ... space + │
				const body: string[] = inner.render(iw);
				const rows = body.map((l) => {
					const pad = " ".repeat(Math.max(0, iw - visibleWidth(l)));
					return "  " + edge("│") + theme.bg(bg, " " + l + pad + " ") + edge("│");
				});
				const bar = "─".repeat(iw + 2);
				const out: string[] = intro ? intro.render(width) : [];
				if (part === "top") out.push("  " + edge("┌" + bar + "┐"));
				out.push(...rows);
				if (part === "bottom") out.push("  " + edge("└" + bar + "┘"));
				return out;
			},
			handleMouse(event: any) {
				return inner.handleMouse?.(event);
			},
			invalidate() {
				inner.invalidate?.();
			},
		};
	};

	pi.registerToolRenderer((toolName, next) => {
		if (EXEMPT.has(toolName)) return next();
		const base = next();
		const hide = (ctx: any) => collapsed && !ctx.expanded;
		// pi hands back the last component we returned; the base renderer wants its own (it reuses it).
		const baseCtx = (ctx: any) => ({ ...ctx, lastComponent: ctx.lastComponent?.inner });

		return {
			renderShell: "self",

			renderCall(args: any, theme: any, ctx: any) {
				lastTheme = theme;
				const summary = (open: boolean) => {
					// One line, like the "Thinking..." fold: ▸ ✓ name  intent  · time. Click it (or ctrl+o) to open.
					const state = ctx.isPartial ? theme.fg("warning", "●") : ctx.isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
					const time = ctx.durationMs != null ? theme.fg("dim", ` ${fmtDur(ctx.durationMs)} ·`) : "";
					const skill = skillOf(toolName, args);
					const head = `${theme.fg("dim", "▸")} ${state} ${theme.fg("toolTitle", skill ? "skill" : label(toolName))}${time} `;
					lastInvalidate = ctx.invalidate;
					const raw = skill ?? argSummary(args);
					// The AI intent when there is one; meanwhile (or for a short call) the plain gist.
					return {
						render(width: number) {
							const intent = !skill ? aiIntent("tool", `${label(toolName)}: ${String(args?.command ?? args?.code ?? raw)}`, ctx.invalidate) : undefined;
							// Once the call is done and its summary is in, the "✓ bash 201ms ·" part hides (it shows when expanded).
							const h = intent && !ctx.isPartial ? `${theme.fg("dim", open ? "▾" : "▸")} ` : open ? head.replace("▸", "▾") : head;
							const text = cut(intent ?? raw, width - 2 - visibleWidth(h));
							return ["  " + h + (intent ? styled(text, (t) => theme.fg("dim", t), CAPS_ON_TOOL) : theme.fg("dim", text))];
						},
						invalidate() {},
					};
				};
				if (hide(ctx)) return summary(false);
				const inner = base?.renderCall
					? base.renderCall(args, theme, baseCtx(ctx))
					: new Text(`${theme.fg("toolTitle", theme.bold(toolName))} ${theme.fg("dim", argSummary(args))}`, 0, 0);
				return bordered(inner, theme, ctx, "top", summary(true));
			},

			renderResult(result: any, options: any, theme: any, ctx: any) {
				if (hide(ctx)) {
					if (ctx.isError && !ctx.isPartial) {
						const msg = oneLine(resultText(result)).slice(0, 160);
						return new Text(theme.fg("error", `  ↳ ${msg || "failed"}`), 1, 0);
					}
					return new Container();
				}
				const inner = base?.renderResult
					? base.renderResult(result, options, theme, baseCtx(ctx))
					: new Text(theme.fg("toolOutput", resultText(result).split("\n").slice(0, options.expanded ? 400 : 10).join("\n")), 0, 0);
				return bordered(inner, theme, ctx, "bottom");
			},
		};
	});

	pi.registerCommand("collapse", {
		description: "Hide tool calls in the main thread (/collapse [on|off|ai on|ai off]); ctrl+o expands them",
		handler: async (args, ctx) => {
			const a = args.trim();
			if (a === "ai" || a === "ai on" || a === "ai off") {
				aiOn = a !== "ai off";
				aiFails = 0;
				ctx.ui.notify(`AI labels ${aiOn ? "on" : "off"} (${AI_MODEL.join("/")}).`, "info");
				return;
			}
			collapsed = a === "on" ? true : a === "off" ? false : !collapsed;
			(globalThis as any).__collapseOn = collapsed;
			ctx.ui.notify(`Tool calls ${collapsed ? "collapsed (ctrl+o to expand)" : "shown"}. Applies to new calls; ctrl+o refreshes old ones.`, "info");
		},
	});
}

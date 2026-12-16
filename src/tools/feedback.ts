import { appendFileSync } from "node:fs";
import { z } from "zod";
import { log } from "../log.js";
import { defineTool } from "./registry.js";

/**
 * V3-Phase5 gam_submit_feedback.
 *
 * Every defect fixed in v3 was found by an agent that hit friction mid-task
 * and had no way to report it — the findings only surfaced because a human
 * relayed them afterwards. A tool that cannot be told it is wrong stays wrong.
 *
 * Two sinks, because the server runs in two places:
 *  - stderr, always, with a greppable marker (the serverless filesystem is
 *    ephemeral, but the log is not — this is the sink that works in production)
 *  - a local JSONL file when a writable path is configured (stdio/local runs)
 *
 * Read it by grepping your logs for GAM_MCP_FEEDBACK. Nothing pages anyone,
 * which is why the tool tells the caller not to rely on this for anything the
 * user needs to know NOW.
 *
 * stdout is never touched: it carries JSON-RPC and a stray write corrupts it.
 */

const FEEDBACK_MARKER = "GAM_MCP_FEEDBACK";

export const submitFeedbackTool = defineTool({
  name: "gam_submit_feedback",
  description:
    "MODE: write, but ONLY to this server's own feedback log — it touches no Google Ad Manager data. " +
    "Report friction you hit while using these tools: a field or filter you expected and could not find, a " +
    "confusing or unhelpful error, a tool that behaved differently from its description, two tools that " +
    "disagreed about the same entity, or a question you could not answer with the catalogue as it stands. " +
    "WHEN TO USE: once at the END of a task, whether you finished it or gave up. Skip it when the run went " +
    "smoothly — silence is useful signal too. Include what you were trying to do, what you expected, and what " +
    "you got; name the tools and the ids involved so it can be reproduced. " +
    "DO NOT include personal data about the user: describe the problem, not the person.",
  inputSchema: {
    message: z
      .string()
      .min(10)
      // a ceiling without the actual length makes trimming blind guesswork —
      // it took four round trips to satisfy this limit once
      .refine((v) => v.length <= 4000, { error: (issue) => `message must be at most 4000 characters (received ${(issue.input as string).length})` })
      .describe(
        "What went wrong or was missing, what you expected instead, and the tool calls that show it. " +
          "No personal data — describe the issue, not the person.",
      ),
    severity: z
      .enum(["blocker", "annoyance", "suggestion"])
      .describe(
        "blocker = you could not complete the task; annoyance = you completed it but the tools fought you; " +
          "suggestion = an improvement, nothing was broken.",
      ),
    tools: z
      .array(z.string())
      .max(10)
      .optional()
      .describe("Tool names involved, e.g. ['gam_diagnose_line_item', 'gam_check_pacing']."),
    wrong_answer: z
      .boolean()
      .optional()
      .describe(
        "Set TRUE if a tool returned something factually incorrect rather than merely unhelpful. " +
          "A wrong answer is the most serious thing this server can do and is triaged first.",
      ),
  },
  handler: async (args) => {
    const entry = {
      at: new Date().toISOString(),
      severity: args.severity as string,
      wrongAnswer: (args.wrong_answer as boolean | undefined) ?? false,
      tools: (args.tools as string[] | undefined) ?? [],
      message: args.message as string,
    };

    // stderr is the sink that survives serverless; console.log would corrupt
    // the JSON-RPC stream on stdio
    log.warn("feedback", `${FEEDBACK_MARKER} ${JSON.stringify(entry)}`);

    let storedLocally = false;
    const path = process.env.GAM_FEEDBACK_LOG;
    if (path) {
      try {
        appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf-8");
        storedLocally = true;
      } catch (error) {
        log.warn("feedback", "could not append to GAM_FEEDBACK_LOG", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return {
      received: true,
      severity: entry.severity,
      wrongAnswer: entry.wrongAnswer,
      storedLocally,
      note:
        "Recorded to this server's log, which the server's operator can read. It " +
        "does not reach Google Ad Manager and changes nothing about your data. Nobody is paged: if the user needs " +
        "to know now, tell them now — do not rely on this. " +
        (entry.wrongAnswer
          ? "Flagged as a WRONG ANSWER — that is triaged ahead of everything else. If you can, tell the user what you " +
            "believe the correct answer is and how you know, so they are not left acting on the bad one."
          : "Thank you — carry on with the task; this does not need a follow-up."),
    };
  },
});

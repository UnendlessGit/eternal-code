import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AgentDefinition, SkillInfo } from "../context/extensions";
import { ToolError } from "../errors";
import { defineTool, type Tool } from "./tool";

/** Lets the model ask the user a multiple-choice question and wait for the answer. */
export const askUserTool = defineTool({
  name: "ask_user",
  description:
    "Ask the user a question and wait for their answer. Use it when a decision is genuinely theirs to make and you can't " +
    "resolve it from the code or sensible defaults: a choice between approaches, a missing requirement, or what to do next " +
    "once a task is done. Give 2 to 4 short options, the one you recommend first; the user can always type something else. " +
    "Don't use it to ask permission for actions: the app already asks before edits and commands.",
  schema: z.object({
    question: z.string().min(1).describe("One clear question that makes sense on its own."),
    options: z
      .array(z.object({ label: z.string().min(1).describe("A short answer, 1 to 5 words."), description: z.string().optional().describe("What choosing it means.") }))
      .min(2)
      .max(4),
    multi_select: z.boolean().default(false).describe("Allow choosing several options."),
  }),
  kind: "read",
  title: (input) => input.question,
  async run(input, context) {
    if (!context.ask) {
      return { content: "No one is available to answer right now. Continue with your best judgment and say what you assumed." };
    }
    const answer = await context.ask({
      question: input.question,
      options: input.options.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })),
      multiSelect: input.multi_select,
      ...(context.toolCallId ? { toolCallId: context.toolCallId } : {}),
    });
    return { content: `The user answered: ${answer}`, summary: answer, display: { type: "answer", question: input.question, answer } };
  },
});

/** A visible task list the model keeps up to date during longer work. */
export const todoTool = defineTool({
  name: "todo_write",
  description:
    "Keep a short task list for work with several steps, so the user can follow along. Send the whole list each time, " +
    "with exactly one item in_progress while you work. Mark items completed as soon as they're done. Skip it for one-step tasks.",
  schema: z.object({
    items: z
      .array(z.object({ content: z.string().min(1).describe("A short imperative step."), status: z.enum(["pending", "in_progress", "completed"]) }))
      .min(1)
      .max(20),
  }),
  kind: "read",
  title: (input) => {
    const done = input.items.filter((i) => i.status === "completed").length;
    return `Task list · ${done}/${input.items.length}`;
  },
  async run(input) {
    const lines = input.items.map((i) => `${i.status === "completed" ? "[x]" : i.status === "in_progress" ? "[>]" : "[ ]"} ${i.content}`);
    return { content: `Task list updated:\n${lines.join("\n")}`, summary: "Updated", display: { type: "todo", items: input.items } };
  },
});

/** Loads a skill's instructions when the task matches it. */
export function createSkillTool(skills: SkillInfo[]): Tool<{ name: string }> {
  return defineTool({
    name: "skill",
    description:
      "Load a skill: detailed instructions for a particular kind of task, listed in the system prompt under Skills. " +
      "When a request matches a skill's description, load it before starting and follow it.",
    schema: z.object({ name: z.string().min(1).describe("The skill's name, exactly as listed.") }),
    kind: "read",
    title: (input) => `Use the ${input.name} skill`,
    async run(input) {
      const skill = skills.find((s) => s.name === input.name) ?? skills.find((s) => s.name.toLowerCase() === input.name.toLowerCase());
      if (!skill) throw new ToolError(`No skill named "${input.name}". Available: ${skills.map((s) => s.name).join(", ")}.`);
      const text = await fs.readFile(skill.file, "utf8");
      // A custom command (Claude Code's .claude/commands): a prompt to carry out, with $ARGUMENTS in it.
      if (/[/\\]commands[/\\]/.test(skill.file)) {
        return {
          content: `Command "/${skill.name}": carry out these instructions. $ARGUMENTS (or $1, $2…) stands for what the user wrote after the command.\n\n${text}`,
          summary: "Loaded",
        };
      }
      return {
        content: `Skill "${skill.name}" (folder: ${path.dirname(skill.file)}; paths in it are relative to that folder):\n\n${text}`,
        summary: "Loaded",
      };
    },
  });
}

/** Hands a self-contained task to a sub-agent with its own context, and returns its report. */
export function createTaskTool(agents: AgentDefinition[]): Tool<{ description: string; prompt: string; agent?: string | undefined }> {
  const list = agents.length ? ` Subagents you can name: ${agents.map((a) => `${a.name} (${a.description})`).join("; ")}.` : "";
  return defineTool({
    name: "task",
    description:
      "Run a sub-agent on a self-contained task and get back its final report. It has its own fresh context and the same tools " +
      "(except this one), so use it for broad searches or research that would otherwise fill your context, or for independent " +
      "pieces of work. Give it a complete brief: it can't see this conversation. Task calls with a read-only subagent (like explore) " +
      "run at the same time, so send several in one turn for independent searches; others run one after another." +
      list,
    schema: z.object({
      description: z.string().min(1).describe("Three to five words saying what the sub-agent does, shown to the user."),
      prompt: z.string().min(1).describe("The full brief: goal, context, what to return."),
      agent: z.string().optional().describe("A subagent's name, if one fits."),
    }),
    kind: "read",
    title: (input) => input.description,
    async run(input, context) {
      if (!context.spawn) throw new ToolError("Sub-agents aren't available here.");
      if (input.agent && !agents.some((a) => a.name === input.agent)) {
        throw new ToolError(`No agent named "${input.agent}". Available: ${agents.map((a) => a.name).join(", ") || "none"}.`);
      }
      const report = await context.spawn({ prompt: input.prompt, description: input.description, ...(input.agent ? { agent: input.agent } : {}) });
      return { content: report || "(The sub-agent returned no report.)", summary: "Done" };
    },
  });
}

export const PLAN_OPTIONS = ["Yes, and auto-accept edits", "Yes, approve each edit", "No, keep planning"] as const;

/** In plan mode: shows the plan to the user and, once approved, lets work begin. */
export const exitPlanTool = defineTool({
  name: "exit_plan_mode",
  description:
    "Only in plan mode: present your finished plan for the user's approval. Write the plan in markdown: the approach, " +
    "the files you'll change and how you'll verify it. If the user approves, you may start making changes; if not, keep planning with their feedback.",
  schema: z.object({ plan: z.string().min(1).describe("The plan, in markdown.") }),
  kind: "read",
  title: () => "Plan ready for review",
  async run(input, context) {
    if (!context.ask) return { content: "No one can approve the plan here. Wait for the user's go-ahead before changing anything." };
    const answer = await context.ask({
      kind: "plan",
      question: input.plan,
      options: PLAN_OPTIONS.map((label) => ({ label })),
      multiSelect: false,
      ...(context.toolCallId ? { toolCallId: context.toolCallId } : {}),
    });
    if (answer === PLAN_OPTIONS[0]) {
      context.setMode?.("auto-edit");
      return { content: "The user approved the plan and turned on auto-accept for edits. Carry it out now.", summary: "Approved" };
    }
    if (answer === PLAN_OPTIONS[1]) {
      context.setMode?.("ask");
      return { content: "The user approved the plan. Carry it out now; they'll approve each edit.", summary: "Approved" };
    }
    return { content: `The user wants to keep planning. Their feedback: ${answer}`, summary: "Keep planning" };
  },
});

/** Lets the model say a goal the user set is done, or that it's stuck and needs them. */
export const goalTool = defineTool({
  name: "goal",
  description:
    "Only when the user has set a goal for this session (it arrives in a <goal> note): report that the goal is fully " +
    "achieved, or that you're blocked and need the user. Until you report, the app keeps asking you to continue toward it, " +
    "so call it as soon as the goal is truly done, not earlier. Never call it for ordinary requests.",
  schema: z.object({
    status: z.enum(["complete", "blocked"]).describe("complete: the goal is achieved. blocked: you can't go on without the user."),
    summary: z.string().min(1).describe("For complete: what you did. For blocked: what you need from the user."),
  }),
  kind: "read",
  title: (input) => (input.status === "complete" ? "Goal complete" : "Needs you to continue the goal"),
  async run(input, context) {
    if (!context.goal) return { content: "No goal is set for this session." };
    const reply = context.goal({ status: input.status, summary: input.summary });
    return { content: reply, summary: input.status === "complete" ? "Done" : "Needs you" };
  },
});

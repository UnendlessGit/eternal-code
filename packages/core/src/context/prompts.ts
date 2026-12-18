/** Requests the apps send for built-in commands, shared so the terminal and desktop apps agree. */

/** /init: Claude Code's /init and Codex's, in one. */
export const INIT_PROMPT =
  "Look through this project and write an AGENTS.md at its root for coding agents that work here later. Cover how to install, build, " +
  "test and run it (the exact commands); how the code is laid out and what the main pieces do; conventions to follow; and anything " +
  "surprising or easy to get wrong. Only include what isn't obvious from reading the code, and keep it under 150 lines. If an " +
  "AGENTS.md or CLAUDE.md already exists, improve it instead of starting over.";

/** /review: after Codex's review rubric. */
export const REVIEW_PROMPT =
  "Review the uncommitted changes in this project (git diff HEAD, plus new files) like a careful senior engineer. Report only real " +
  "problems this change introduces that its author would want to fix: bugs, broken edge cases, security holes, missing error " +
  "handling. Skip style nitpicks. For each finding give a priority ([P0] must fix … [P3] minor), the file and line, what's wrong and " +
  "why, briefly. Most serious first. If you find nothing worth fixing, say so plainly. Don't change any files.";

/** A note for the agent that isn't shown as a chat message (the apps hide these). */
const note = (kind: string, text: string) => `<eternal-note kind="${kind}">\n${text}\n</eternal-note>`;

/** What the agent is told when a goal is set, after each stretch of work, and when the goal changes. */
export const GOAL_NOTES = {
  start: (goal: string) =>
    note(
      "goal",
      `The user set a goal for this session:\n${goal}\n\nWork toward it on your own, step by step. After each stretch of work the app asks you to ` +
        `continue. When the goal is fully achieved, call the goal tool with status "complete". If you can't go on without the user, ` +
        `call it with status "blocked" and say what you need.`,
    ),
  continue: (goal: string) =>
    note(
      "goal-continue",
      `Keep working toward the goal:\n${goal}\n\nBefore you report it complete, check the work against the goal (run the tests, look at the result). ` +
        `Call the goal tool when it's achieved, or if you're blocked.`,
    ),
  update: (goal: string) => note("goal-update", `The user changed the goal. It is now:\n${goal}\n\nWork toward the new goal from here.`),
};

/** How many rounds a goal runs on its own before it pauses for the user. */
export const MAX_GOAL_ROUNDS = 50;

import type { GoalUpdate } from "@eternal-code/core";

/** A goal set with /goal: what the agent works toward on its own, round after round, until it reports back. */
export class GoalState {
  text = "";
  status: "none" | "active" | "paused" | "complete" | "blocked" = "none";
  summary = "";
  rounds = 0;

  start(text: string): void {
    this.text = text;
    this.status = "active";
    this.summary = "";
    this.rounds = 0;
  }

  clear(): void {
    this.text = "";
    this.status = "none";
    this.summary = "";
    this.rounds = 0;
  }

  /** The agent's goal tool. */
  readonly report = (update: GoalUpdate): string => {
    if (this.status === "none") return "No goal is set for this session.";
    this.status = update.status;
    this.summary = update.summary;
    return update.status === "complete"
      ? "The goal is marked complete. Finish with a short summary for the user."
      : "The goal is on hold until the user replies. Tell them plainly what you need.";
  };
}

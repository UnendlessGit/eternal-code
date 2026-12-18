import { describe, expect, it } from "vitest";
import { keyCaps, keyLabel } from "../src/keys";

describe("shortcut labels", () => {
  it("keeps Mac symbols on a Mac", () => {
    expect(keyLabel("Changes (⇧⌘D)", true)).toBe("Changes (⇧⌘D)");
  });
  it("spells shortcuts out elsewhere", () => {
    expect(keyLabel("⇧⌘D", false)).toBe("Ctrl+Shift+D");
    expect(keyLabel("Permission mode (⇧Tab in the message box, or ⇧⌘M)", false)).toBe("Permission mode (Shift+Tab in the message box, or Ctrl+Shift+M)");
    expect(keyLabel("Save (⌘↵)", false)).toBe("Save (Ctrl+Enter)");
    expect(keyLabel("⌘,", false)).toBe("Ctrl+,");
    expect(keyCaps(["⇧", "⌘", "O"], false)).toEqual(["Ctrl", "Shift", "O"]);
    expect(keyCaps(["⇧", "↵"], false)).toEqual(["Shift", "Enter"]);
    expect(keyCaps(["⌘", "1", "–", "9"], false)).toEqual(["Ctrl", "1", "–", "9"]);
  });
});

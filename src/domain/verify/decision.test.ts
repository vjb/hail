import { describe, expect, it } from "vitest";
import type { VerifyOutput } from "@/ai/provider";
import { credentialDoubts, interpret } from "./decision";

// The pay decision without a database: what the model said, plus what Hail knows about each photo.

const CHECKLIST = ["Sign readable", "Store name visible"];

/** The model likes everything: only Hail's own rules can hold the money back. */
const allGood = {
  summary: "Checked.",
  photos: [{ code: "matches", screen: false, generated_or_edited: false }],
  same_scene: null,
  concerns: [],
  checklist: CHECKLIST.map((item) => ({ item, passed: true, reason: "r", confidence: 0.95 })),
} as VerifyOutput;

const signed = (validation: string) => ({ issuer: "Camera Co", generator: null, signedAt: null, validation, aiGenerated: false });
const decideFor = (source: "camera" | "file" | null, hasHiddenValue: boolean, validation?: string) =>
  interpret(allGood, CHECKLIST, [{ code: "ABC", source, credentials: validation ? signed(validation) : null }], [], hasHiddenValue);

describe("a photo the worker's browser says came from the camera", () => {
  it("goes to the owner when the task has no hidden value", () => {
    const r = decideFor("camera", false);
    expect(r.result).toBe("uncertain");
    expect(r.rationale).toMatch(/can't be shown to come from a camera/);
  });

  it("can pay by itself when the task has a hidden value to match", () => {
    expect(decideFor("camera", true).result).toBe("pass");
  });

  it("isn't rescued by a signature anybody could make, only by one from a trusted issuer", () => {
    expect(decideFor("camera", false, "Valid").result).toBe("uncertain");
    expect(decideFor("file", false, "Valid").result).toBe("uncertain");
    expect(decideFor("camera", false, "Trusted").result).toBe("pass");
  });

  it("an unknown source is treated the same way", () => {
    expect(decideFor(null, false).result).toBe("uncertain");
  });
});

it("every photo without backing is named", () => {
  expect(credentialDoubts([null, signed("Trusted"), null], ["camera", "camera", "camera"], false).map((d) => d.slice(0, 7))).toEqual(["Photo 1", "Photo 3"]);
});

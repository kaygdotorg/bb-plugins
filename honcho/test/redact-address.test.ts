import { describe, expect, it } from "vitest";
import { redact, REDACTED } from "../lib/redact";

describe("address redaction (Q61)", () => {
  it.each([
    ["US", "1600 Pennsylvania Ave NW, Washington, DC 20500"],
    ["US with unit", "742 Evergreen Terrace, Apt 2B, Springfield, IL 62704-1234"],
    ["US short", "350 5th Avenue"],
    ["US multi-word", "12 North Maple Grove Rd"],
    ["CA", "290 Bremner Blvd, Toronto, ON M5V 3L9"],
    ["UK", "221B Baker Street, London NW1 6XE"],
    ["UK no comma postcode", "10 Downing Street SW1A 2AA"],
    ["DE", "Hauptstraße 5, 10115 Berlin"],
    ["DE two words", "Berliner Str. 12a"],
    ["FR", "12 rue de la Paix, 75002 Paris"],
    ["ES", "Calle de Alcalá 45"],
  ])("masks a %s address", (_, address) => {
    const r = redact(`The office at ${address} is closed`);
    expect(r).toEqual({ text: `The office at ${REDACTED} is closed`, count: 1 });
  });
  it.each([
    ["my address is 4 Privet Drive, Little Whinging, Surrey.", "my address is ", "."],
    ["I live at 17 Cherry Tree Lane, London", "I live at ", ""],
    ["please ship to 55 Oak Ridge Way, Austin, TX 73301. Thanks", "please ship to ", ". Thanks"],
    ["My home address is 8 chemin des Vignes, 69005 Lyon\nnext line", "My home address is ", "\nnext line"],
  ])("masks a lead-in: %s", (text, before, after) => {
    const r = redact(text);
    expect(r.text).toBe(`${before}${REDACTED}${after}`);
    expect(r.count).toBe(1);
  });
  it.each([
    "const port = 8080; // 12 lines", "see src/12 Main St/index.ts", "open /home/kayg/12 Oak Street.md",
    "https://example.com/12 Main Street", "listening on 127.0.0.1:8080", "server at 10.0.0.5:443 Way",
    "4 Drive bays in the NAS", "the box has 8 GB drive space", "an 8 TB Hard Drive", "100 Main", "100 Main is the entry",
    "took 300 ms", "error at line 12 Dr", "v1.2.3 Main Street release", "foo_12 Main St", "2026-11-16T10:30:00Z",
    "| 4 | Drive | ok |\n|---|---|---|", "ship to production in 2 days", "send it to 3 people", "I live at home",
    "deploy 2 Way merges", "the ratio was 3 St Clair", "we use 1 Place holder",
  ])("keeps %s", text => expect(redact(text)).toEqual({ text, count: 0 }));
});

describe("seed phrase length", () => {
  const words = "abandon ability able about above absent absorb abstract absurd abuse access accident".split(" ");
  it("stops after 12 words instead of running on", () => {
    const r = redact(`my seed phrase is ${words.join(" ")} and then we went home`);
    expect(r.text).toBe(`my seed phrase is ${REDACTED} and then we went home`);
  });
  it("keeps 24 words when there are 24", () => {
    const phrase = [...words, ...words].join(" ");
    expect(redact(`seed phrase: ${phrase} done`).text).toBe(`seed phrase: ${REDACTED} done`);
  });
  it("does not take a short run that continues mid-sentence", () => {
    const text = "the seed phrase is stored safely inside the vault Today";
    expect(redact(text).text).toBe(text);
  });
});

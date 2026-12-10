// @ts-check

// The third case: the wrong plant was delivered, for the third time. Everything here is invented: the shop, the people
// and the order.

/** @typedef {import("./format.js").Scenario} Scenario */

/** @type {Scenario} */
export const wrongPlant = {
  id: "wrong-plant",
  source: "built-in",
  company: "Potted Post",
  temperament: "june",
  startMood: 7,
  openingLine:
    "I ordered a fiddle leaf fig, and for the third time I received a rubber plant. Before you read me a script, please check my order.",
  customerKnows: [
    "She ordered one fiddle leaf fig in a medium pot, item code F as in fig, one two zero.",
    "Three deliveries in a row brought a rubber plant instead, each time with her name on the box.",
    "The first two times, support said sorry and sent a replacement, which was the wrong plant again.",
    "The shop's own returns page says a wrong item is collected for free within thirty days, and she still has all three.",
    "She has the photos of all three delivery notes, and each shows the rubber plant's item code.",
    "Her order number is five five one zero six.",
    "She wants the plant for a new office that opens in two weeks.",
  ],
  customerWants: [
    "Someone who finds out why the wrong plant keeps coming before anything is sent again.",
    "The right plant, checked by a person before it leaves the warehouse, or her money back.",
    "The three rubber plants collected for free, as the returns page promises.",
  ],
  agentMayOffer: [
    "Ask the warehouse to check the item code on her order, and call her back today with what they found.",
    "Send a fiddle leaf fig that a person checks by hand before it is packed, arriving within a week.",
    "Book a free collection of all three rubber plants.",
    "Refund the whole order.",
  ],
  acceptable:
    "A plan that finds the cause first and then sends the right plant, checked by a person, with a date, or a full refund. The free collection of the three wrong plants on top makes her noticeably warmer. An honest I don't know yet, I'll find out, counts for more than a smooth promise.",
};

// @ts-check

// The first case: a plant that was paid for with express shipping and never arrived.
// Everything here is invented: the shop, the people and the order.

/** @typedef {import("./format.js").Scenario} Scenario */

/** @type {Scenario} */
export const lateDelivery = {
  id: "late-delivery",
  source: "built-in",
  company: "Potted Post",
  temperament: "dana",
  startMood: 7,
  openingLine:
    "Finally, a human! I paid for express delivery nine days ago, and my sister's birthday present still hasn't shown up.",
  customerKnows: [
    "Nine days ago she ordered a large potted lemon tree as a birthday present for her sister.",
    "She paid extra for express delivery, which promised delivery within two working days.",
    "The tracking page has said in transit for a week and has not changed since.",
    "The birthday party is this Saturday, three days from now.",
    "She already wrote two emails to the shop and got no answer.",
    "Her order number is four seven one nine two. It is in both of her emails.",
    "She has ordered from the shop before and was happy until now.",
  ],
  customerWants: [
    "A plant that arrives before Saturday, or an honest answer that it will not.",
    "Her money back for the express delivery she paid for and did not get.",
    "One person who takes responsibility instead of another automatic reply.",
  ],
  agentMayOffer: [
    "Send a new lemon tree today with express delivery, at no cost, arriving on Friday.",
    "Refund the express delivery fee.",
    "Refund the whole order.",
    "Call her back tomorrow morning with the tracking status of the new plant.",
  ],
  acceptable:
    "A concrete plan that gets a plant to her before Saturday, or a full refund, from someone who owns the problem. A refund of the express fee on top makes her noticeably warmer.",
};

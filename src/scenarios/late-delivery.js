// @ts-check

// The first case: a plant that was paid for with express shipping and never arrived.
// Everything here is invented: the shop, the people and the order.

/**
 * @typedef {object} Scenario
 * @property {string} id
 * @property {string} company The invented shop the caller works for.
 * @property {number} startMood 0 (calm) to 10 (walks out). The customer's mood when the call is put through.
 * @property {string[]} customerKnows Facts the customer knows and may mention.
 * @property {string[]} customerWants What the customer wants out of the call, most important first.
 * @property {string[]} agentMayOffer What the support agent is allowed to offer.
 * @property {string} acceptable What the customer accepts as a solution.
 */

/** @type {Scenario} */
export const lateDelivery = {
  id: "late-delivery",
  company: "Potted Post",
  startMood: 7,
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

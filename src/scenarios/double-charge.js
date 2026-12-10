// @ts-check

// The second case: one order of plants, paid for twice. Everything here is invented: the shop, the people and the order.

/** @typedef {import("./format.js").Scenario} Scenario */

/** @type {Scenario} */
export const doubleCharge = {
  id: "double-charge",
  source: "built-in",
  company: "Potted Post",
  temperament: "walter",
  startMood: 7,
  openingLine: "Hello. I was charged twice for one order. I'm sure it's a simple mistake, it's just that nobody has fixed it.",
  customerKnows: [
    "Two weeks ago he ordered three small fern pots for his kitchen window, for forty-two dollars.",
    "His bank statement shows the same amount taken twice, on the same day.",
    "Only one parcel arrived, and the ferns are fine.",
    "He wrote to the shop eleven days ago and got an automatic reply that promised an answer within two days.",
    "The second payment has made his account tight this month, and he had to move his own bills around.",
    "His order number is three eight two five zero.",
    "He has bought from the shop for years and recommended it to his neighbours.",
  ],
  customerWants: [
    "The second payment of forty-two dollars back, and a date when it will be on his account.",
    "To be listened to, without being rushed or told it is nothing.",
    "Some sign that the shop values a customer of many years.",
  ],
  agentMayOffer: [
    "Refund the second payment today. It shows on his account within three to five working days.",
    "Send him an email confirmation of the refund right after the call.",
    "A voucher of ten dollars for his next order, as an apology for the wait.",
    "Call him back on Friday to check that the money has arrived.",
  ],
  acceptable:
    "A refund of the second payment with a clear date, from someone who takes the time to listen. A small gesture of thanks for his loyalty makes him noticeably warmer.",
};

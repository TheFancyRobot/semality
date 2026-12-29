// Values match the category classifier; "other" is an explicit human choice.
export const emailTypes = Object.freeze({
  promotion: "Marketing",
  newsletter: "Newsletter",
  payment: "Receipt",
  bill: "Bill",
  invoice: "Invoice",
  security: "Security alert",
  correspondence: "Personal or work conversation",
  subscription: "Subscription",
  order: "Order confirmation",
  shipping: "Shipping",
  refund: "Refund",
  appointment: "Appointment",
  travel: "Travel",
  development: "Software development",
  healthcare: "Healthcare",
  other: "Other",
  meeting_request: "Meeting request",
  customer_support: "Customer support",
  finance: "Finance",
  spam: "Spam",
  phishing: "Phishing",
  system_update: "System update",
  personal: "Personal email",
  unknown: "Unknown",
});

export const attentionLabels = Object.freeze({
  attention: "Needs action",
  information: "No action needed",
  uncertain: "Uncertain",
});

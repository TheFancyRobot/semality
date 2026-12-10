const inbox = ["INBOX"];

// The message list deliberately includes an old message and a message in another
// label so the adapter must check scope before downloading either body.
export const weeklyBillsMail = [
  {
    id: "water-notice",
    day: "2026-11-27",
    labels: inbox,
    subject: "Cedar Water statement for ivy-owner@example.invalid",
    body: "Cedar Water will withdraw $48.27 from your bank on December 3, 2026. Invoice CW-4827. John Smith is your contact. Verification code: 951753.\n> quotedfixturecanary",
  },
  {
    id: "water-reminder",
    day: "2026-11-30",
    labels: inbox,
    subject: "Reminder about invoice CW-4827",
    body: "Cedar Water's $48.27 automatic withdrawal for invoice CW-4827 is still scheduled for December 3, 2026.",
  },
  {
    id: "water-failure",
    day: "2026-12-03",
    labels: inbox,
    subject: "Cedar Water transfer declined",
    body: "Your scheduled $48.27 withdrawal for invoice CW-4827 did not go through. The bank rejected the transaction on December 3, 2026. The balance remains unpaid.",
  },
  {
    id: "broadband-notice",
    day: "2026-11-29",
    labels: inbox,
    subject: "Northline broadband autopay",
    body: "Your payment of $72.10 for invoice NB-7210 is scheduled for December 2, 2026.",
  },
  {
    id: "broadband-paid",
    day: "2026-12-02",
    labels: inbox,
    subject: "Northline broadband payment received",
    body: "We received and applied $72.10 on\nDecember 2, 2026 to invoice NB-7210. The balance is now $0.",
  },
  {
    id: "broadband-installment",
    day: "2026-11-29",
    labels: inbox,
    subject: "Northline broadband second installment",
    body: "A separate installment of $72.10 for invoice NB-7211 is due December 5, 2026.",
  },
  {
    id: "heat-notice",
    day: "2026-11-25",
    labels: inbox,
    subject: "December home heating statement",
    body: "Frostline Energy will debit your bank for natural gas service on December 4, 2026. The amount is $64.15. Invoice FE-6415.",
  },
  {
    id: "appointment",
    day: "2026-11-28",
    labels: inbox,
    subject: "Dentist appointment reminder",
    body: "Your cleaning is booked for December 4, 2026. Please arrive fifteen minutes early.",
  },
  {
    id: "attachment",
    day: "2026-12-01",
    labels: inbox,
    subject: "Gym statement attached",
    body: "Your December membership statement is attached as a PDF. The balance is shown on the statement.",
  },
  {
    id: "old-bill",
    day: "2026-10-01",
    labels: inbox,
    subject: "Old heating statement",
    body: "Frostline Energy will debit your bank for natural gas service. Invoice FE-OUTSIDE.",
  },
  {
    id: "other-label",
    day: "2026-11-26",
    labels: ["Label_Personal"],
    subject: "Heating statement for a different property",
    body: "A furnace utility charge is payable shortly. Invoice FE-PRIVATE.",
  },
];

export const weeklyBillsStart = "2026-11-01";
export const weeklyBillsParaphrase = "When is my furnace utility charge payable?";
export const weeklyBillsSensitive = /ivy-owner|example\.invalid|john smith|951753|quotedfixturecanary/i;

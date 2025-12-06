const express = require("express");
const multer = require("multer");
const PDFParser = require("pdf2json");
const moment = require("moment");

const app = express();
const port = 8000;

// CORS setup
const allowedOrigins = [
  "http://localhost:5173",
  "https://mpesawrapped2025.vercel.app",
];
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (allowedOrigins.includes(origin)) {
    res.header("Access-Control-Allow-Origin", origin);
  }

  res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  res.header("Access-Control-Allow-Credentials", "true");

  if (req.method === "OPTIONS") {
    return res.sendStatus(200);
  }

  next();
});

// Multer setup
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

// Parse M-Pesa PDF statement
const parseMpesaStatement = (text) => {
  const transactions = [];
  const lines = text.split("\n");

  let currentTransaction = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    // Skip empty lines and headers
    if (
      !line ||
      line.includes("Receipt No") ||
      line.includes("Page ") ||
      line.includes("Disclaimer") ||
      line.includes("MPESA FULL STATEMENT")
    ) {
      continue;
    }

    // Check if this line starts with a receipt number (transaction ID pattern)
    const receiptMatch = line.match(
      /^([A-Z0-9]{10,})\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})\s+(.+)/
    );

    if (receiptMatch) {
      // This is the start of a new transaction
      const [, receiptNo, datetime, restOfLine] = receiptMatch;

      // Look ahead to find the amounts on the next line(s)
      let j = i + 1;
      let detailsLines = [restOfLine];
      let amountsLine = null;

      // Collect detail lines until we find the line with amounts
      while (j < lines.length && j < i + 5) {
        const nextLine = lines[j].trim();

        // Check if this line contains the amounts (COMPLETED followed by numbers)
        const amountMatch = nextLine.match(
          /(COMPLETED|FAILED)\s+([\d,]+\.\d{2})\s+([\d,]+\.\d{2})\s+([\d,]+\.\d{2})/
        );

        if (amountMatch) {
          amountsLine = amountMatch;
          break;
        } else if (nextLine && !nextLine.match(/^[A-Z0-9]{10,}/)) {
          // This is a continuation of details
          detailsLines.push(nextLine);
        } else {
          break;
        }
        j++;
      }

      if (amountsLine) {
        const [, status, paidIn, withdrawn, balance] = amountsLine;
        const details = detailsLines.join(" ").trim();

        const paidInNum = parseFloat(paidIn.replace(/,/g, ""));
        const withdrawnNum = parseFloat(withdrawn.replace(/,/g, ""));
        const balanceNum = parseFloat(balance.replace(/,/g, ""));

        // Determine transaction type and flow
        let type = "Unknown";
        if (details.includes("Merchant Payment")) type = "Merchant Payment";
        else if (details.includes("Send Money")) type = "Send Money";
        else if (details.includes("Pay Bill")) type = "Pay Bill";
        else if (details.includes("Funds received")) type = "Received";
        else if (details.includes("Business Payment"))
          type = "Business Payment";
        else if (details.includes("Customer Transfer")) type = "Transfer";
        else if (details.includes("Customer Payment")) type = "Payment";
        else if (details.includes("Airtime Purchase")) type = "Airtime";
        else if (details.includes("OD Loan Repayment")) type = "OD Repayment";
        else if (details.includes("Withdrawal")) type = "Withdrawal";
        else if (details.includes("OverDraft")) type = "Overdraft";

        // Determine the actual transaction amount
        let amount = 0;
        let flow = "Received";

        if (withdrawnNum > 0) {
          amount = -withdrawnNum;
          flow = "Sent";
        } else if (paidInNum > 0) {
          amount = paidInNum;
          flow = "Received";
        }

        transactions.push({
          date_time: moment(datetime, "YYYY-MM-DD HH:mm:ss").toISOString(),
          transaction_id: receiptNo,
          type: type,
          details: details,
          status: status,
          amount: amount,
          balance: balanceNum,
          flow: flow,
        });

        i = j; // Skip the lines we've already processed
      }
    }
  }

  return transactions;
};

// Analytics logic
const runAnalytics = (transactions) => {
  if (transactions.length === 0) {
    return {
      total_sent: 0,
      total_received: 0,
      total_transactions: 0,
      monthly_spending: [],
      top_merchants: [],
      biggest_month: null,
      early_bird_tx: null,
    };
  }

  const sentTransactions = transactions.filter((t) => t.flow === "Sent");
  const receivedTransactions = transactions.filter(
    (t) => t.flow === "Received"
  );

  const totalSent = sentTransactions.reduce(
    (a, b) => a + Math.abs(b.amount),
    0
  );
  const totalReceived = receivedTransactions.reduce((a, b) => a + b.amount, 0);

  // Monthly Spending
  const monthlySpendingMap = sentTransactions.reduce((map, tx) => {
    const monthYear = moment(tx.date_time).format("YYYY-MM");
    const currentAmount = map.get(monthYear) || 0;
    map.set(monthYear, currentAmount + Math.abs(tx.amount));
    return map;
  }, new Map());

  const monthlySpending = Array.from(monthlySpendingMap.entries())
    .map(([month, amount]) => ({ month, amount }))
    .sort((a, b) => moment(a.month).valueOf() - moment(b.month).valueOf());

  // Top Merchants
  const merchantMap = sentTransactions.reduce((map, tx) => {
    const recipient = tx.details;
    const currentAmount = map.get(recipient) || 0;
    map.set(recipient, currentAmount + Math.abs(tx.amount));
    return map;
  }, new Map());

  const topMerchants = Array.from(merchantMap.entries())
    .map(([name, amount]) => ({ name, amount }))
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 5);

  // Biggest Month
  const biggestMonth =
    monthlySpending.length > 0
      ? monthlySpending.reduce(
          (max, month) => (month.amount > max.amount ? month : max),
          monthlySpending[0]
        )
      : null;

  // Early Bird Transaction
  const earlyBirdTx = sentTransactions.find((tx) => {
    const hour = moment(tx.date_time).hours();
    return hour >= 0 && hour < 6;
  });

  return {
    total_transactions: transactions.length,
    total_sent: totalSent,
    total_received: totalReceived,
    monthly_spending: monthlySpending,
    top_merchants: topMerchants,
    biggest_month: biggestMonth
      ? {
          month: moment(biggestMonth.month).format("MMMM YYYY"),
          amount: biggestMonth.amount,
        }
      : null,
    early_bird_tx: earlyBirdTx
      ? {
          time: moment(earlyBirdTx.date_time).format("h:mm A"),
          amount: earlyBirdTx.amount,
          details: earlyBirdTx.details,
        }
      : null,
  };
};

// Routes
app.get("/", (req, res) => {
  res.send("MPesa Wrapped Backend is running!");
});

app.post("/upload-and-wrap/", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ detail: "No PDF file uploaded." });
    }

    const pdfParser = new PDFParser(null, 1);

    const rawText = await new Promise((resolve, reject) => {
      pdfParser.on("pdfParser_dataError", (errData) =>
        reject(new Error(errData.parserError))
      );

      pdfParser.on("pdfParser_dataReady", () => {
        resolve(pdfParser.getRawTextContent());
      });

      pdfParser.parseBuffer(req.file.buffer);
    });

    console.log("Extracted text length:", rawText.length);
    console.log("First 500 chars:", rawText.substring(0, 500));

    // Parse transactions
    const transactions = parseMpesaStatement(rawText);

    console.log(`Found ${transactions.length} transactions`);

    if (transactions.length === 0) {
      console.log("Sample of extracted text:");
      console.log(rawText.substring(0, 2000));
      return res.status(400).json({
        detail:
          "Could not extract any transactions. Ensure the statement format is valid.",
      });
    }

    // Run analytics
    const analytics = runAnalytics(transactions);
    res.json(analytics);
  } catch (error) {
    console.error("Backend Processing Error:", error);
    res.status(500).json({
      detail: `Server error during processing: ${error.message}`,
    });
  }
});

app.listen(port, () => {
  console.log(`Express server running at http://localhost:${port}`);
});

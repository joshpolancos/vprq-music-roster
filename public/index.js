import "dotenv/config";
import express from "express";
import cors from "cors";
import nodemailer from "nodemailer";

const app = express();
const port = process.env.PORT || 3001;
const sendDelayMs = Number(process.env.MAIL_SEND_DELAY_MS ?? 250);

// Allow requests from your frontend origin (or same-origin if served together)
app.use(
  cors({
    origin: process.env.ALLOWED_ORIGIN
      ? process.env.ALLOWED_ORIGIN.split(",").map((s) => s.trim())
      : true,
  })
);
app.use(express.json({ limit: "256kb" }));

const transporter = nodemailer.createTransport({
  host: "smtp.gmail.com",
  port: 587,
  secure: false, // STARTTLS on port 587
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_APP_PASSWORD,
  },
});

// Verify SMTP credentials on startup
transporter.verify((err) => {
  if (err) {
    console.error("Gmail SMTP connection check failed:", err.message);
  } else {
    console.log("Gmail SMTP transporter is ready.");
  }
});

function isValidEmail(email) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/api/send-roster-email", async (req, res) => {
  try {
    // Optional API key check if NOTIFY_API_KEY is configured
    if (process.env.NOTIFY_API_KEY) {
      const providedKey = req.get("x-notify-key");
      if (providedKey !== process.env.NOTIFY_API_KEY) {
        return res.status(401).json({ error: "Unauthorized request." });
      }
    }

    const { to, subject, text, html } = req.body || {};

    const rawRecipients = Array.isArray(to) ? to : typeof to === "string" ? to.split(",") : [];
    const recipients = [
      ...new Set(rawRecipients.map((e) => String(e).trim().toLowerCase()).filter(isValidEmail)),
    ];

    if (recipients.length === 0) {
      return res.status(400).json({ error: "At least one valid recipient email is required." });
    }

    const cleanSubject = String(subject || "").trim();
    if (!cleanSubject) {
      return res.status(400).json({ error: "Email subject is required." });
    }

    const cleanText = String(text || "").trim();
    const cleanHtml = typeof html === "string" ? html.trim() : "";
    if (!cleanText && !cleanHtml) {
      return res.status(400).json({ error: "Email body is required." });
    }

    if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) {
      return res.status(500).json({ error: "Server email credentials are not configured." });
    }

    const sent = [];
    const failed = [];

    for (let i = 0; i < recipients.length; i++) {
      const recipient = recipients[i];

      try {
        const info = await transporter.sendMail({
          from: `"VPRQ Music Team" <${process.env.GMAIL_USER}>`,
          to: recipient,
          subject: cleanSubject,
          ...(cleanText ? { text: cleanText } : {}),
          ...(cleanHtml ? { html: cleanHtml } : {}),
        });

        sent.push({
          recipient,
          messageId: info.messageId,
        });
      } catch (err) {
        console.error(`Failed to send email to ${recipient}:`, err?.message || err);
        failed.push({
          recipient,
          error: err?.response || err?.message || "Failed to send email.",
        });
      }

      // Pace sends slightly between recipients to reduce burst spikes
      if (i < recipients.length - 1) {
        await sleep(sendDelayMs);
      }
    }

    if (sent.length === 0) {
      return res.status(500).json({
        ok: false,
        error: "Failed to send email to any recipient.",
        sentCount: 0,
        failedCount: failed.length,
        failed,
      });
    }

    return res.status(200).json({
      ok: true,
      sentCount: sent.length,
      failedCount: failed.length,
      sent,
      ...(failed.length > 0 ? { failed } : {}),
    });
  } catch (err) {
    console.error("Failed to send Gmail SMTP email:", err);
    return res.status(500).json({
      error: err?.response || err?.message || "Failed to send email via Gmail SMTP.",
    });
  }
});

app.listen(port, () => {
  console.log(`VPRQ mail API listening on http://localhost:${port}`);
});

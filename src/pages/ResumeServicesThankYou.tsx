import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  CheckCircle2,
  MessageCircle,
  Home,
  Clock,
  Loader2,
  ShieldAlert,
} from "lucide-react";

const API_URL = import.meta.env.VITE_API_URL;
const WHATSAPP_URL = "https://wa.me/917506836835";

/**
 * Where the receipt token is stashed so a page refresh (or the back button)
 * doesn't lose it. sessionStorage, not localStorage — it dies with the tab,
 * and the token expires server-side after 6 hours regardless.
 */
const RECEIPT_KEY = "rw_resume_receipt";

const PACKAGE_LABELS: Record<string, string> = {
  basic: "Basic Rewrite",
  professional: "Fresher / Early-Career Resume",
  linkedin: "LinkedIn Makeover",
};

interface Receipt {
  orderId: string;
  reference: string;
  name: string;
  email: string;
  mobile: string;
  targetRole: string;
  package: string;
  amount: number;
  paidAt: string;
  razorpayPaymentId: string;
  resumeFileName: string;
}

type ViewState = "checking" | "valid" | "invalid";

export default function ResumeServicesThankYou() {
  const navigate = useNavigate();
  const location = useLocation() as {
    state?: { receiptToken?: string; orderId?: string; package?: string };
  };

  const [viewState, setViewState] = useState<ViewState>("checking");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState("");
  const redirectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let cancelled = false;

    const confirm = async () => {
      // The token arrives from the payment redirect. Fall back to
      // sessionStorage so refreshing the page still works.
      let token = location.state?.receiptToken || "";
      if (!token) {
        try {
          token = sessionStorage.getItem(RECEIPT_KEY) || "";
        } catch {
          token = "";
        }
      }

      if (!token) {
        if (!cancelled) {
          setError("This page is only available right after a completed payment.");
          setViewState("invalid");
        }
        return;
      }

      if (!API_URL) {
        if (!cancelled) {
          setError("We couldn't reach the server to confirm your order.");
          setViewState("invalid");
        }
        return;
      }

      try {
        const res = await fetch(
          `${API_URL}/api/resume/order/receipt?token=${encodeURIComponent(token)}`
        );
        const data = await res.json().catch(() => ({}));

        if (cancelled) return;

        if (!res.ok || !data?.success) {
          // Bad or expired token — drop it so a refresh doesn't keep retrying.
          try {
            sessionStorage.removeItem(RECEIPT_KEY);
          } catch {
            /* ignore */
          }
          setError(data?.message || "We couldn't confirm this order.");
          setViewState("invalid");
          return;
        }

        try {
          sessionStorage.setItem(RECEIPT_KEY, token);
        } catch {
          /* ignore — page still works, it just won't survive a refresh */
        }

        setReceipt(data.order);
        setViewState("valid");
      } catch {
        if (!cancelled) {
          setError("We couldn't reach the server to confirm your order.");
          setViewState("invalid");
        }
      }
    };

    confirm();
    return () => {
      cancelled = true;
    };
  }, [location.state]);

  // Anyone who landed here without a real payment goes back to the order page.
  useEffect(() => {
    if (viewState !== "invalid") return;
    redirectTimer.current = setTimeout(
      () => navigate("/resume-services", { replace: true }),
      4000
    );
    return () => {
      if (redirectTimer.current) clearTimeout(redirectTimer.current);
    };
  }, [viewState, navigate]);

  /* ── Confirming ───────────────────────────────────────────────── */
  if (viewState === "checking") {
    return (
      <div className="min-h-[70vh] flex items-center justify-center bg-gray-50 px-4 py-16">
        <div className="text-center">
          <Loader2 className="h-8 w-8 text-blue-600 animate-spin mx-auto mb-4" />
          <p className="text-sm text-gray-500">Confirming your order…</p>
        </div>
      </div>
    );
  }

  /* ── No valid receipt ─────────────────────────────────────────── */
  if (viewState === "invalid") {
    return (
      <div className="min-h-[70vh] flex items-center justify-center bg-gray-50 px-4 py-16">
        <div className="bg-white rounded-3xl shadow-xl border border-gray-100 p-8 sm:p-10 max-w-md w-full text-center">
          <div className="flex justify-center mb-6">
            <div className="w-16 h-16 bg-amber-100 rounded-full flex items-center justify-center">
              <ShieldAlert className="h-8 w-8 text-amber-600" />
            </div>
          </div>

          <h1 className="text-2xl font-bold text-gray-900 mb-2">Nothing to show here</h1>
          <p className="text-gray-600 text-sm leading-relaxed mb-6">
            {error} If you've just paid and are seeing this, check your email for the
            confirmation — your order is safe. Otherwise, start a new order below.
          </p>

          <div className="flex flex-col gap-3">
            <button
              onClick={() => navigate("/resume-services", { replace: true })}
              className="w-full bg-blue-600 hover:bg-blue-700 text-white py-3 rounded-xl font-semibold text-sm transition"
            >
              Go to Resume Writing
            </button>
            <a
              href={WHATSAPP_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full bg-emerald-600 hover:bg-emerald-700 text-white py-3 rounded-xl font-semibold text-sm transition flex items-center justify-center gap-2"
            >
              <MessageCircle className="h-4 w-4" /> Need help? WhatsApp us
            </a>
          </div>

          <p className="text-[11px] text-gray-400 mt-5">Redirecting you in a moment…</p>
        </div>
      </div>
    );
  }

  /* ── Confirmed ────────────────────────────────────────────────── */
  const packageLabel = receipt ? PACKAGE_LABELS[receipt.package] || receipt.package : "";

  return (
    <div className="min-h-[70vh] flex items-center justify-center bg-gray-50 px-4 py-16">
      <div className="bg-white rounded-3xl shadow-xl border border-gray-100 p-8 sm:p-10 max-w-md w-full text-center">
        <div className="flex justify-center mb-6">
          <div className="w-16 h-16 bg-emerald-100 rounded-full flex items-center justify-center">
            <CheckCircle2 className="h-8 w-8 text-emerald-600" />
          </div>
        </div>

        <h1 className="text-2xl font-bold text-gray-900 mb-2">Payment confirmed</h1>
        <p className="text-gray-600 text-sm leading-relaxed mb-6">
          Thanks{receipt?.name ? `, ${receipt.name.split(" ")[0]}` : ""} — we've received your
          payment and your resume order is confirmed. A confirmation email is on its way to{" "}
          <strong className="text-gray-800">{receipt?.email}</strong>.
        </p>

        {/* Server-confirmed order details */}
        {receipt && (
          <div className="border border-gray-200 rounded-xl divide-y divide-gray-100 text-left mb-6">
            {[
              ["Order", receipt.reference],
              ["Package", packageLabel],
              ["Target role", receipt.targetRole || "—"],
              ["Amount paid", `₹${receipt.amount}`],
              ["Resume attached", receipt.resumeFileName || "Not uploaded"],
            ].map(([label, value]) => (
              <div key={label} className="flex justify-between gap-4 px-4 py-2.5">
                <span className="text-xs text-gray-500">{label}</span>
                <span className="text-xs font-semibold text-gray-900 truncate text-right">
                  {value}
                </span>
              </div>
            ))}
          </div>
        )}

        <div className="bg-indigo-50 rounded-xl p-4 flex items-start gap-3 text-left mb-8">
          <Clock className="h-5 w-5 text-indigo-600 flex-shrink-0 mt-0.5" />
          <p className="text-xs text-indigo-800 leading-relaxed">
            Your resume will be delivered to your email within <strong>36–48 hours</strong>. Two
            free revisions are included if anything needs changing.
          </p>
        </div>

        <div className="flex flex-col gap-3">
          <a
            href={WHATSAPP_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="w-full bg-emerald-600 hover:bg-emerald-700 text-white py-3 rounded-xl font-semibold text-sm transition flex items-center justify-center gap-2"
          >
            <MessageCircle className="h-4 w-4" /> Message us on WhatsApp
          </a>
          <button
            onClick={() => navigate("/")}
            className="w-full bg-gray-100 hover:bg-gray-200 text-gray-800 py-3 rounded-xl font-semibold text-sm transition flex items-center justify-center gap-2"
          >
            <Home className="h-4 w-4" /> Back to home
          </button>
        </div>

        {receipt?.razorpayPaymentId && (
          <p className="text-[11px] text-gray-400 mt-5 font-mono break-all">
            Payment ID: {receipt.razorpayPaymentId}
          </p>
        )}
      </div>
    </div>
  );
}
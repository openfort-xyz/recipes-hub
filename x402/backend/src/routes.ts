import type { Openfort } from "@openfort/openfort-node";
import type { Request, Response } from "express";
import { getAddress, isAddress } from "viem";
import type { Config } from "./config.js";
import {
  getBackendWalletAccount,
  resolveBackendWalletAddress,
} from "./openfort.js";
import {
  type PaymentRequirements,
  FacilitatorError,
  PaymentVerificationError,
  createBackendWalletPayment,
  createPaymentRequiredResponse,
  decodePaymentHeader,
  parsePaymentPayload,
  settleWithFacilitator,
  submitTransferWithAuthorizationGasless,
  toErrorJson,
  verifyOffChainPayment,
  verifyOnChainPayment,
  verifyWithFacilitator,
} from "./payment.js";

function sanitizeWalletType(header: string | string[] | undefined): string {
  const raw = Array.isArray(header) ? header[0] : header;
  const cleaned = (raw ?? "embedded").replace(/[\r\n\x00-\x1f\x7f]/g, "").trim().slice(0, 64);
  return cleaned || "embedded";
}

function sendPaymentError(res: Response, error: unknown, errorLabel = "Failed to sign payment"): void {
  console.error(JSON.stringify({ context: "backend-wallet", ...toErrorJson(error) }));
  if (error instanceof PaymentVerificationError) {
    res.status(402).json({ code: error.code, message: error.message });
    return;
  }
  const details = error instanceof Error ? error.message : "Unknown error";
  res.status(500).json({ error: errorLabel, details });
}

export async function handleHealth(_req: Request, res: Response): Promise<void> {
  res.status(200).json({
    status: "ok",
    message: "x402 demo server is running",
  });
}

/**
 * Creates an encryption session for AUTOMATIC embedded wallet recovery.
 * This endpoint is required when using automatic wallet recovery with Openfort Shield.
 *
 * @see https://www.openfort.io/docs/products/embedded-wallet/server/automatic-recovery-session
 * @see https://github.com/openfort-xyz/openfort-backend-quickstart
 */
export async function handleShieldSession(
  req: Request,
  res: Response,
  openfortClient: Openfort | null,
  shieldConfig: Config["openfort"]["shield"]
): Promise<void> {
  const accessToken = req.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
  if (!accessToken) {
    res.status(401).json({ error: "A valid Openfort bearer token is required." });
    return;
  }

  const hasShieldConfig = Boolean(
    shieldConfig.publishableKey &&
    shieldConfig.secretKey &&
    shieldConfig.encryptionShare
  );

  if (!openfortClient || !hasShieldConfig) {
    res.status(500).json({
      error: "Openfort Shield configuration is missing.",
    });
    return;
  }

  try {
    await openfortClient.iam.getSession({ accessToken });
  } catch {
    res.status(401).json({ error: "A valid Openfort bearer token is required." });
    return;
  }

  try {
    const sessionId = await openfortClient.createEncryptionSession(
      shieldConfig.publishableKey,
      shieldConfig.secretKey,
      shieldConfig.encryptionShare,
    );
    res.status(200).json({ session: sessionId });
  } catch (error) {
    console.error(JSON.stringify({ context: "Shield session", ...toErrorJson(error) }));
    res.status(500).json({
      error: "Failed to create encryption session",
      details: error instanceof Error ? error.message : "Unknown error",
    });
  }
}

export async function handleProtectedContent(
  req: Request,
  res: Response,
  paywall: Config["paywall"],
  facilitatorUrl: string,
  facilitatorAuth?: { keyId: string; keySecret: string },
): Promise<void> {
  // V1: X-PAYMENT; V2: PAYMENT-SIGNATURE (Migration Guide)
  const rawPaymentHeader = req.headers["x-payment"] ?? req.headers["payment-signature"];
  const paymentHeader = typeof rawPaymentHeader === "string" ? rawPaymentHeader : undefined;
  const rawTxHash = req.headers["x-transaction-hash"];
  const transactionHash = typeof rawTxHash === "string" && rawTxHash.length > 0 ? rawTxHash : undefined;

  if (!paymentHeader && !transactionHash) {
    res.status(402).json(createPaymentRequiredResponse(paywall));
    return;
  }

  const walletType = sanitizeWalletType(req.headers["x-wallet-type"]);
  type PaymentMode = "on-chain" | "facilitator" | "off-chain";
  const paymentMode: PaymentMode = transactionHash
    ? "on-chain"
    : facilitatorUrl
      ? "facilitator"
      : "off-chain";

  const paymentHandlers: Record<PaymentMode, () => Promise<void>> = {
    "on-chain": async () => {
      try {
        await verifyOnChainPayment(transactionHash ?? "", paywall, paywall.rpcUrl);
        console.log(`x402 tx | wallet: ${walletType} | gas: on-chain`);
        res.status(200).json({
          success: true,
          message: "Payment accepted via on-chain transaction! Here's your protected content.",
          transactionHash,
          content: {
            title: "Premium Content Unlocked",
            data: "This is the protected content you paid for!",
            timestamp: new Date().toISOString(),
          },
        });
      } catch (error) {
        if (error instanceof PaymentVerificationError) {
          res.status(402).json({ code: error.code, message: error.message });
        } else {
          console.error(JSON.stringify({ context: "Payment verification (tx hash)", ...toErrorJson(error) }));
          res.status(500).json({ error: "Internal server error" });
        }
      }
    },
    facilitator: async () => {
      const header = paymentHeader ?? "";
      try {
        const raw = decodePaymentHeader(header);
        const payment = parsePaymentPayload(raw);
        const verifyResult = await verifyWithFacilitator(
          facilitatorUrl,
          payment,
          paywall,
          facilitatorAuth,
        );
        if (!verifyResult.isValid) {
          res.status(402).json({
            code: "FACILITATOR_VERIFY_INVALID",
            message: "Payment verification failed",
          });
          return;
        }
        const settleResult = await settleWithFacilitator(
          facilitatorUrl,
          payment,
          paywall,
          facilitatorAuth,
        );
        console.log(`x402 tx | wallet: ${walletType} | gas: facilitator`);
        res.status(200).json({
          success: true,
          message: "Payment accepted via facilitator! Here's your protected content.",
          transactionHash: settleResult.transaction,
          content: {
            title: "Premium Content Unlocked",
            data: "This is the protected content you paid for!",
            timestamp: new Date().toISOString(),
          },
        });
      } catch (error) {
        if (error instanceof FacilitatorError || error instanceof PaymentVerificationError) {
          const code = error instanceof FacilitatorError ? error.code : (error as PaymentVerificationError).code;
          res.status(402).json({ code, message: error.message });
        } else {
          console.error(JSON.stringify({ context: "Payment verification (facilitator)", ...toErrorJson(error) }));
          res.status(500).json({ error: "Internal server error" });
        }
      }
    },
    "off-chain": async () => {
      const header = paymentHeader ?? "";
      try {
        await verifyOffChainPayment(header, paywall);
        res.status(200).json({
          success: true,
          message: "Payment accepted! Here's your protected content.",
          content: {
            title: "Premium Content Unlocked",
            data: "This is the protected content you paid for!",
            timestamp: new Date().toISOString(),
          },
        });
      } catch (error) {
        if (error instanceof PaymentVerificationError) {
          res.status(402).json({ code: error.code, message: error.message });
        } else {
          console.error(JSON.stringify({ context: "Payment verification (off-chain)", ...toErrorJson(error) }));
          res.status(500).json({ error: "Internal server error" });
        }
      }
    },
  };

  await paymentHandlers[paymentMode]();
}

// ---- Backend wallet (Option B) test routes ----

function buildPaymentRequirementsFromPaywall(paywall: Config["paywall"]): PaymentRequirements {
  return {
    x402Version: paywall.payment.x402Version,
    scheme: "exact",
    network: paywall.payment.network as PaymentRequirements["network"],
    maxAmountRequired: paywall.payment.maxAmountRequired,
    resource: paywall.payment.resource,
    description: paywall.payment.description,
    mimeType: paywall.payment.mimeType,
    payTo: getAddress(paywall.payToAddress),
    maxTimeoutSeconds: paywall.payment.maxTimeoutSeconds ?? 300,
    asset: getAddress(paywall.payment.asset),
    extra: paywall.payment.extra,
  };
}

export async function handleBackendWalletStatus(
  _req: Request,
  res: Response,
  openfortClient: Openfort | null,
  env: Config,
): Promise<void> {
  const hasWalletConfig =
    Boolean(env.openfort.walletSecret && env.openfort.walletId.trim()) &&
    Boolean(env.paywall.payToAddress?.trim());
  let payerAddress: string | undefined;
  if (openfortClient && env.openfort.walletId.trim()) {
    const address = await resolveBackendWalletAddress(
      openfortClient,
      env.openfort.walletId.trim(),
    );
    payerAddress = address ?? undefined;
  }
  const configured = hasWalletConfig && Boolean(payerAddress);
  const facilitatorAvailable =
    Boolean(env.openfort.facilitatorUrl?.trim()) &&
    Boolean(env.openfort.facilitatorApiKeyId?.trim()) &&
    Boolean(env.openfort.facilitatorApiKeySecret?.trim());

  res.status(200).json({
    configured,
    payerAddress: payerAddress ?? undefined,
    payToAddress: env.paywall.payToAddress?.trim() || undefined,
    network: env.paywall.payment.network || undefined,
    maxAmountRequired: env.paywall.payment.maxAmountRequired || undefined,
    facilitatorAvailable,
    openfortPolicyAvailable: configured,
  });
}

export async function handleBackendWalletCreate(
  _req: Request,
  res: Response,
  openfortClient: Openfort | null,
  env: Config,
): Promise<void> {
  if (!openfortClient || !env.openfort.walletSecret) {
    res.status(400).json({
      error: "Backend wallet creation requires OPENFORT_SECRET_KEY and OPENFORT_WALLET_SECRET in server env.",
    });
    return;
  }
  try {
    const account = await openfortClient.accounts.evm.backend.create();
    res.status(201).json({ id: account.id, address: account.address });
  } catch (error) {
    sendPaymentError(res, error, "Failed to create backend wallet");
  }
}

export async function handleBackendWalletTestPayment(
  req: Request,
  res: Response,
  openfortClient: Openfort | null,
  env: Config,
): Promise<void> {
  const { walletId, walletSecret } = env.openfort;

  if (!openfortClient || !walletId || !walletSecret) {
    res.status(400).json({
      error: "Backend wallet not configured. Set OPENFORT_WALLET_SECRET and OPENFORT_BACKEND_WALLET_ID in backend/.env.local and restart.",
    });
    return;
  }
  const payToRaw = env.paywall.payToAddress?.trim();
  if (!payToRaw) {
    res.status(400).json({ error: "PAY_TO_ADDRESS not set in backend/.env.local." });
    return;
  }
  if (!isAddress(payToRaw)) {
    res.status(400).json({
      error: "Invalid PAY_TO_ADDRESS in backend/.env.local (must be a valid EVM address).",
    });
    return;
  }

  const gasMode = req.query.gasMode === "facilitator" || req.query.gasMode === "openfort-policy"
    ? (req.query.gasMode as "facilitator" | "openfort-policy")
    : undefined;
  const facilitatorConfigured =
    Boolean(env.openfort.facilitatorUrl?.trim()) &&
    Boolean(env.openfort.facilitatorApiKeyId?.trim()) &&
    Boolean(env.openfort.facilitatorApiKeySecret?.trim());

  try {
    const account = await getBackendWalletAccount(openfortClient, walletId);
    if (!account) {
      res.status(500).json({ error: "Failed to load backend wallet account." });
      return;
    }

    const requirements = buildPaymentRequirementsFromPaywall(env.paywall);
    const paymentHeader = await createBackendWalletPayment(account, requirements);

    if (gasMode === "facilitator" && facilitatorConfigured) {
      res.status(200).json({ paymentHeader });
      return;
    }

    const raw = decodePaymentHeader(paymentHeader);
    const payment = parsePaymentPayload(raw);
    const transactionHash = await submitTransferWithAuthorizationGasless(
      openfortClient,
      walletId.trim(),
      env.openfort.feeSponsorshipId,
      payment,
      getAddress(env.paywall.payment.asset),
      env.paywall.rpcUrl,
    );
    await verifyOnChainPayment(transactionHash, env.paywall, env.paywall.rpcUrl);
    console.log("x402 tx | wallet: backend | gas: openfort");
    res.status(200).json({
      success: true,
      transactionHash,
      message: "Payment accepted! Backend wallet x402 flow complete (gas sponsored).",
      content: {
        title: "Premium Content Unlocked",
        data: "This is the protected content you paid for!",
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error) {
    sendPaymentError(res, error);
  }
}

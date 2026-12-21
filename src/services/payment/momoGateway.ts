import { randomUUID } from 'crypto';
import {
  MTN_MOMO_CONSUMER_KEY,
  MTN_MOMO_CONSUMER_SECRET,
  MTN_MOMO_SUBSCRIPTION_KEY,
  MTN_MOMO_ENVIRONMENT,
  MTN_MOMO_BASE_URL,
  MTN_MOMO_CALLBACK_URL,
} from '../../config/env';
import { PaymentRequestPayload, PaymentResponseResult } from '../../@types/drexdel_app_types';
import { logger } from '../../config/logger';

/**
 * PROJECT DREXDEL - REAL MTN MoMo (Collection API) GATEWAY
 *
 * Implements the live MTN MoMo RequestToPay flow end-to-end:
 *
 *   1. OAuth2 client-credentials token:
 *      POST {base}/collection/v1_0/token/  (Basic auth <consumerKey>:<consumerSecret>,
 *      Ocp-Apim-Subscription-Key + X-Target-Environment headers)
 *   2. RequestToPay push:
 *      POST {base}/collection/v1_0/requesttopay  (Bearer <access_token>) -> 202 Accepted
 *      MTN then triggers a USSD prompt on the payer's phone and posts a
 *      SUCCESSFUL / FAILED callback to our X-Callback-Url webhook.
 *   3. Status fallback:
 *      GET {base}/collection/v1_0/requesttopay/{referenceId}  -> PENDING / SUCCESSFUL / FAILED
 *
 * The gateway NEVER fabricates a successful payment. If any required MTN
 * configuration is absent, it returns a hard failure describing exactly which
 * env var to set, so the app stays honest instead of silently minting tickets
 * for money that was never collected.
 */

const MTN_BASE_URLS: Record<string, string> = {
  sandbox: 'https://sandbox.momodeveloper.mtn.com',
  production: 'https://proxy.momoapi.mtn.com',
};

const TOKEN_ENDPOINT = '/collection/v1_0/token/';
const REQUEST_TO_PAY_ENDPOINT = '/collection/v1_0/requesttopay';

interface CachedToken {
  token: string;
  expiresAt: number;
}

export class MtnMoMoGateway {
  private cachedToken: CachedToken | null = null;

  /**
   * Resolve the live base URL for the configured environment (sandbox or
   * production) unless an explicit override is provided.
   */
  private resolveBaseUrl(): string {
    return MTN_MOMO_BASE_URL || MTN_BASE_URLS[MTN_MOMO_ENVIRONMENT] || MTN_BASE_URLS.sandbox;
  }

  /** True when every value MTN requires for a RequestToPay push is configured. */
  public isConfigured(): boolean {
    return Boolean(
      MTN_MOMO_CONSUMER_KEY &&
        MTN_MOMO_CONSUMER_SECRET &&
        MTN_MOMO_SUBSCRIPTION_KEY &&
        MTN_MOMO_CALLBACK_URL
    );
  }

  /** Human-readable list of which MTN config vars are still missing. */
  private missingConfig(): string[] {
    const missing: string[] = [];
    if (!MTN_MOMO_CONSUMER_KEY) missing.push('MTN_MOMO_CONSUMER_KEY');
    if (!MTN_MOMO_CONSUMER_SECRET) missing.push('MTN_MOMO_CONSUMER_SECRET');
    if (!MTN_MOMO_SUBSCRIPTION_KEY) missing.push('MTN_MOMO_SUBSCRIPTION_KEY');
    if (!MTN_MOMO_CALLBACK_URL) missing.push('MTN_MOMO_CALLBACK_URL');
    return missing;
  }

  /**
   * Acquire (and cache) the short-lived bearer token for the app.
   * Uses the consumer key + secret over HTTP Basic.
   */
  public async getAccessToken(): Promise<string> {
    if (this.cachedToken && Date.now() < this.cachedToken.expiresAt) {
      return this.cachedToken.token;
    }

    const baseUrl = this.resolveBaseUrl();
    const credentials = Buffer.from(
      `${MTN_MOMO_CONSUMER_KEY}:${MTN_MOMO_CONSUMER_SECRET}`
    ).toString('base64');

    logger.info({ url: `${baseUrl}${TOKEN_ENDPOINT}` }, 'MTN MoMo acquiring OAuth token');

    const response = await fetch(`${baseUrl}${TOKEN_ENDPOINT}`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${credentials}`,
        'X-Target-Environment': MTN_MOMO_ENVIRONMENT,
        'Ocp-Apim-Subscription-Key': MTN_MOMO_SUBSCRIPTION_KEY,
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      },
      body: 'grant_type=client_credentials',
    });

    if (!response.ok) {
      const detail = await this.safeReadBody(response);
      logger.error({ status: response.status, detail }, 'MTN MoMo token request failed');
      throw new Error(`MTN MoMo token request failed (${response.status}): ${detail}`);
    }

    const data = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
    };

    if (!data.access_token) {
      throw new Error('MTN MoMo token response did not include an access_token');
    }

    const ttlMs =
      (typeof data.expires_in === 'number' ? data.expires_in * 1000 : 3600 * 1000) -
      60 * 1000;
    this.cachedToken = { token: data.access_token, expiresAt: Date.now() + ttlMs };
    return data.access_token;
  }
/**
   * Push a RequestToPay to MTN for the given payment. Returns success only
   * when MTN accepted the request (HTTP 202). The returned gatewayReference is
   * the X-Reference-Id MTN uses to identify the request and to match the
   * SUCCESSFUL callback; it is what the webhook verification + status polling
   * key off.
   */
  public async requestPayment(payload: PaymentRequestPayload): Promise<PaymentResponseResult> {
    if (!payload.customerPhone) {
      return this.failureResult(payload, 'FAILED_MTN_MISSING_PHONE', 'MTN MoMo requires a valid customer phone number.');
    }

    const missing = this.missingConfig();
    if (missing.length > 0) {
      return this.failureResult(
        payload,
        'FAILED_MTN_CONFIG_INCOMPLETE',
        `MTN MoMo is not fully configured. Set: ${missing.join(', ')}`
      );
    }

    const referenceId = randomUUID();
    const baseUrl = this.resolveBaseUrl();

    try {
      const accessToken = await this.getAccessToken();

      const body = {
        amount: String(payload.amount || 0),
        currency: payload.currency || 'RWF',
        externalId: payload.transactionId, // our internal tx, echoed back in the callback
        payer: {
          partyIdType: 'MSISDN',
          partyId: payload.customerPhone.replace(/\D/g, ''),
        },
        payerMessage: 'Drexd payment',
        payeeNote: 'Drexd ticket purchase subscription',
      };

      logger.info(
        { referenceId, transactionId: payload.transactionId, url: `${baseUrl}${REQUEST_TO_PAY_ENDPOINT}` },
        'MTN MoMo pushing RequestToPay'
      );

      const response = await fetch(`${baseUrl}${REQUEST_TO_PAY_ENDPOINT}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'X-Reference-ID': referenceId, // case-insensitive per MTN (X-Reference-Id)
          'X-Target-Environment': MTN_MOMO_ENVIRONMENT,
          'X-Callback-URL': MTN_MOMO_CALLBACK_URL, // case-insensitive (X-Callback-Url)
          'Ocp-Apim-Subscription-Key': MTN_MOMO_SUBSCRIPTION_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

      if (response.status !== 202) {
        const detail = await this.safeReadBody(response);
        logger.error(
          { status: response.status, referenceId, detail },
          'MTN MoMo RequestToPay rejected'
        );
        return this.failureResult(
          payload,
          'FAILED_MTN_REJECTED',
          `MTN MoMo rejected the payment request (${response.status}): ${detail}`
        );
      }

      // 202 Accepted: USSD prompt dispatched. Ticket is issued only when MTN
      // posts a SUCCESSFUL callback to the telecom webhook.
      return {
        success: true,
        transactionId: payload.transactionId,
        gatewayReference: referenceId,
        escrowStatus: 'held_in_escrow',
      };
    } catch (error: any) {
      logger.error({ err: error, transactionId: payload.transactionId }, 'MTN MoMo request failed');
      return this.failureResult(
        payload,
        'FAILED_MTN_CONNECT',
        error?.message || 'Failed to reach the MTN MoMo API.'
      );
    }
  }

  /**
   * Query MTN for the current status of an already-pushed RequestToPay.
   * Useful as a webhook-miss fallback or for a periodic reconciliation worker.
   */
  public async checkTransactionStatus(referenceId: string): Promise<'SUCCESSFUL' | 'FAILED' | 'PENDING'> {
    if (!this.isConfigured()) {
      return 'FAILED';
    }

    const baseUrl = this.resolveBaseUrl();
    const accessToken = await this.getAccessToken();

    const response = await fetch(`${baseUrl}${REQUEST_TO_PAY_ENDPOINT}/${referenceId}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'X-Target-Environment': MTN_MOMO_ENVIRONMENT,
        'Ocp-Apim-Subscription-Key': MTN_MOMO_SUBSCRIPTION_KEY,
      },
    });

    if (!response.ok) {
      throw new Error(`MTN MoMo status request failed (${response.status})`);
    }

    const data = (await response.json()) as { status?: string };
    const status = data.status || 'PENDING';
    if (status !== 'SUCCESSFUL' && status !== 'FAILED' && status !== 'PENDING') {
      return 'PENDING';
    }
    return status as 'SUCCESSFUL' | 'FAILED' | 'PENDING';
  }

  private failureResult(
    payload: PaymentRequestPayload,
    gatewayReference: string,
    error: string
  ): PaymentResponseResult {
    return {
      success: false,
      transactionId: payload.transactionId,
      gatewayReference,
      error,
      escrowStatus: 'failed',
    };
  }

  private async safeReadBody(response: Response): Promise<string> {
    try {
      const text = await response.text();
      return text.slice(0, 500);
    } catch {
      return response.statusText || 'unknown error';
    }
  }
}

export const mtnMoMoGateway = new MtnMoMoGateway();

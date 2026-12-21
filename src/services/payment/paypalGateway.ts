import { PaymentRequestPayload, PaymentResponseResult } from '../../@types/drexdel_app_types';

export class PayPalGateway {
  private readonly clientId: string;
  private readonly secret: string;
  private readonly mode: string;
  private paypalClient: any;

  constructor(clientId: string, secret: string, mode: string) {
    this.clientId = clientId;
    this.secret = secret;
    this.mode = mode;

    if (clientId && secret) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const paypal = require('@paypal/checkout-server-sdk');
        const environment = paypal.core[this.mode === 'live' ? 'LiveEnvironment' : 'SandboxEnvironment'];
        this.paypalClient = new paypal.core.PayPalHttpClient(
          new environment(clientId, secret)
        );
      } catch {
        this.paypalClient = null;
      }
    }
  }

  public get isConfigured(): boolean {
    return Boolean(this.paypalClient);
  }

  /**
   * Creates a PayPal Order for the payment and returns the approval URL the
   * mobile app must open (PayPal-hosted login + consent screen).
   */
  public async createOrder(payload: PaymentRequestPayload, returnUrl: string, cancelUrl: string): Promise<{ orderId: string; approveUrl: string }> {
    if (!payload.customerEmail) {
      throw new Error('PayPal payments require a customer email address.');
    }
    if (!this.paypalClient) {
      throw new Error('PayPal credentials are missing or PayPal SDK is unavailable.');
    }

    const request = new (require('@paypal/checkout-server-sdk').orders.OrdersCreateRequest)();
    request.prefer('return=representation');
    request.requestBody({
      intent: 'CAPTURE',
      purchase_units: [{
        amount: {
          currency_code: payload.currency || 'USD',
          value: (payload.amount || 0).toFixed(2),
        },
        description: `Drexdel ticket ${payload.transactionId}`.slice(0, 127),
        custom_id: payload.transactionId, // echoed back so capture maps to our Payment
      }],
      payer: { email_address: payload.customerEmail },
      application_context: {
        brand_name: 'Drexdel',
        landing_page: 'NO_PREFERENCE',
        user_action: 'PAY_NOW',
        // PayPal redirects here after buyer approval; token=<orderId> is appended.
        return_url: returnUrl,
        cancel_url: cancelUrl,
      },
    });

    const response = await this.paypalClient.execute(request);
    const order = response.result;
    const approveLink = order?.links?.find?.((l: any) => l?.rel === 'approve')?.href;
    if (!order?.id || !approveLink) {
      throw new Error('PayPal did not return an approval link.');
    }
    return { orderId: order.id as string, approveUrl: approveLink as string };
  }

  /**
   * Captures an approved Order. Only a COMPLETED capture counts as money
   * received — callers must issue tickets solely on this result.
   */
  public async captureOrder(orderId: string): Promise<{ captured: boolean; status: string; reference: string }> {
    if (!this.paypalClient) {
      throw new Error('PayPal credentials are missing or PayPal SDK is unavailable.');
    }

    const request = new (require('@paypal/checkout-server-sdk').orders.OrdersCaptureRequest)(orderId);
    request.prefer('return=representation');
    const response = await this.paypalClient.execute(request);
    const capture = response.result;

    const status = String(capture?.status || '').toUpperCase();
    const reference =
      capture?.purchase_units?.[0]?.payments?.captures?.[0]?.id || orderId;

    return {
      captured: status === 'COMPLETED',
      status: status || 'UNKNOWN',
      reference,
    };
  }

  public async processPayment(payload: PaymentRequestPayload): Promise<PaymentResponseResult> {
    if (!payload.customerEmail) {
      return {
        success: false,
        transactionId: payload.transactionId,
        gatewayReference: 'FAILED_PAYPAL_MISSING_EMAIL',
        error: 'PayPal payments require a customer email address.',
        escrowStatus: 'failed'
      };
    }

    if (!this.paypalClient) {
      return {
        success: false,
        transactionId: payload.transactionId,
        gatewayReference: 'FAILED_PAYPAL_GATEWAY_UNINITIALIZED',
        error: 'PayPal credentials are missing or PayPal SDK is unavailable.',
        escrowStatus: 'failed'
      };
    }

    try {
      const request = new (require('@paypal/checkout-server-sdk').orders.OrdersCreateRequest)();
      request.prefer('return=representation');
      request.requestBody({
        intent: 'CAPTURE',
        purchase_units: [{
          amount: {
            currency_code: payload.currency || 'USD',
            value: (payload.amount || 0).toFixed(2),
          },
          description: `Ticket purchase ${payload.transactionId}`,
        }],
        payer: {
          email_address: payload.customerEmail,
        },
        application_context: {
          brand_name: 'Drexdel',
          landing_page: 'NO_PREFERENCE',
          user_action: 'PAY_NOW',
        },
      });

      const order = await this.paypalClient.execute(request);
      return {
        success: true,
        transactionId: payload.transactionId,
        gatewayReference: order.result.id,
        escrowStatus: 'held_in_escrow'
      };
    } catch (error: any) {
      return {
        success: false,
        transactionId: payload.transactionId,
        gatewayReference: 'FAILED_PAYPAL_PAYMENT',
        error: error?.message || 'PayPal authorization failed.',
        escrowStatus: 'failed'
      };
    }
  }
}

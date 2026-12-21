import { STRIPE_SECRET_KEY, PAYPAL_CLIENT_ID, PAYPAL_SECRET, PAYPAL_MODE, PAYMENT_PROVIDER } from '../../config/env';
import { CardGateway } from './cardGateway';
import { PayPalGateway } from './paypalGateway';
import { MtnMoMoGateway } from './momoGateway';

// NOTE: Airtel Money is intentionally OMITTED. The old Airtel gateway
// (airtelGateway.ts) was a pure simulation that returned a fake success without
// calling any provider. It is not wired up here so no code path can reach it.
// Do NOT re-add until a real Airtel Money integration exists, or tickets would
// be issued without any actual collection.

export const cardGateway = new CardGateway(STRIPE_SECRET_KEY);
export const paypalGateway = new PayPalGateway(PAYPAL_CLIENT_ID, PAYPAL_SECRET, PAYPAL_MODE);
export const mtnMoMoGateway = new MtnMoMoGateway();

export const defaultPaymentProvider = PAYMENT_PROVIDER;

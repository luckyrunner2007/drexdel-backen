import { StripeProvider as NativeStripeProvider } from '@stripe/stripe-react-native';
import type { ReactNode } from 'react';
import { STRIPE_PUBLISHABLE_KEY } from '../config/clientEnv';

export function StripeProvider({ children }: { children: ReactNode }) {
  return (
    <NativeStripeProvider publishableKey={STRIPE_PUBLISHABLE_KEY}>
      <>{children}</>
    </NativeStripeProvider>
  );
}

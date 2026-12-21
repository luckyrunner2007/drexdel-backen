import React, { createContext, useContext } from 'react';
import { STRIPE_PUBLISHABLE_KEY } from '../config/clientEnv';

interface StripeContextType {
  publishableKey: string | null;
}

const StripeContext = createContext<StripeContextType>({ publishableKey: null });

export const useStripeContext = () => useContext(StripeContext);

export const StripeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  return (
    <StripeContext.Provider value={{ publishableKey: STRIPE_PUBLISHABLE_KEY }}>
      {children}
    </StripeContext.Provider>
  );
};

export default StripeProvider;
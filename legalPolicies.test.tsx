/**
 * C1 — Terms of Service / Privacy Policy / Refund Policy: in-app + app.json links
 *
 * The gap this locks shut: `app/legal/terms` and `app/legal/privacy` existed as
 * Expo Router routes that NOTHING in the app linked to (so they were
 * undiscoverable), there was no Refund Policy at all, and `app.json` carried no
 * policy URLs — a Play Console / App Store submission requirement.
 */
import React from 'react';
import { render, fireEvent } from '@testing-library/react-native';
import * as fs from 'fs';
import * as path from 'path';
import { router } from 'expo-router';
import TermsOfService from '../src/screens/Legal/TermsOfService';
import PrivacyPolicy from '../src/screens/Legal/PrivacyPolicy';
import RefundPolicy from '../src/screens/Legal/RefundPolicy';
import LegalScreen from '../src/screens/Legal/LegalScreen';

jest.mock('expo-router');

// eslint-disable-next-line @typescript-eslint/no-var-requires
const appJson = require('../app.json');
const ROOT = path.join(__dirname, '..');
const POLICY_SLUGS = ['terms', 'privacy', 'refund'] as const;

const SCREENS: Array<[string, React.ComponentType]> = [
  ['Terms of Service', TermsOfService],
  ['Privacy Policy', PrivacyPolicy],
  ['Refund Policy', RefundPolicy],
];

beforeEach(() => {
  (router.push as jest.Mock).mockClear();
});

describe('Legal policy screens', () => {
  it.each(SCREENS)('renders the %s screen with a title and last-updated date', async (title, Screen) => {
    // `render` is async in this RNTL version (see DmThreadScreen.test.tsx).
    const { getByText } = (await render(<Screen />)) as any;

    expect(getByText(title)).toBeTruthy();
    expect(getByText(/Last updated:/)).toBeTruthy();
  });

  it('the refund policy documents the mechanics the backend actually implements', async () => {
    const { getByText } = (await render(<RefundPolicy />)) as any;

    // Backend behaviour this wording must keep matching:
    //  - a refund window before the event (Terms of Service §5: 14 days)
    //  - payouts to the original payment method via the original provider
    //  - `POST /v1/payments/:transactionId/refund` voids the ticket (REFUNDED),
    //    so a refunded credential can no longer be scanned at the gate.
    expect(getByText(/14 days/)).toBeTruthy();
    expect(getByText(/original payment method/)).toBeTruthy();
    expect(getByText(/voided and can no longer be used to enter/)).toBeTruthy();
  });
});

describe('Policies are reachable in-app', () => {
  it('ships a route file for every policy and registers each one in the stack', () => {
    const layout = fs.readFileSync(path.join(ROOT, 'app', '_layout.tsx'), 'utf8');

    for (const slug of POLICY_SLUGS) {
      expect(fs.existsSync(path.join(ROOT, 'app', 'legal', `${slug}.tsx`))).toBe(true);
      expect(layout).toContain(`name="legal/${slug}"`);
    }

    // ...plus the hub itself.
    expect(fs.existsSync(path.join(ROOT, 'app', 'legal', 'index.tsx'))).toBe(true);
    expect(layout).toContain('name="legal"');
  });

  it('the legal hub navigates to all three policies and to account deletion', async () => {
    const { getByTestId } = (await render(<LegalScreen />)) as any;

    for (const slug of POLICY_SLUGS) {
      await fireEvent.press(getByTestId(`legal-link-${slug}`));
      expect(router.push).toHaveBeenCalledWith(`/legal/${slug}`);
    }

    await fireEvent.press(getByTestId('legal-link-delete-account'));
    expect(router.push).toHaveBeenCalledWith('/settings/delete-account');
  });

  it('both profile surfaces expose the entry point to the legal hub', () => {
    // The profile tab renders HistoryVault for regular users and OrganiserHub for
    // promoters. If only one links out, half the users cannot reach the policies.
    const vault = fs.readFileSync(
      path.join(ROOT, 'src', 'screens', 'Dashboard', 'HistoryVault.tsx'),
      'utf8'
    );
    const organiserHub = fs.readFileSync(
      path.join(ROOT, 'src', 'screens', 'Dashboard', 'OrganiserHub.tsx'),
      'utf8'
    );

    expect(vault).toContain("router.push('/legal')");
    expect(organiserHub).toContain("router.push('/legal')");
  });
});

describe('Store-facing policy links in app.json', () => {
  it('declares an https URL for every policy plus a support address', () => {
    const legal = appJson?.expo?.extra?.legal;

    expect(legal).toBeDefined();
    for (const slug of POLICY_SLUGS) {
      expect(typeof legal[slug]).toBe('string');
      expect(legal[slug]).toMatch(/^https:\/\/\S+$/);
    }
    expect(legal.supportEmail).toMatch(/^[^@\s]+@[^@\s]+$/);
  });
});

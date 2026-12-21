import { jest } from '@jest/globals';
export const useLocalSearchParams = jest.fn();
export const useRouter = jest.fn();
export const Stack = jest.fn();
export const StackScreen = jest.fn();
export const router = { back: jest.fn(), push: jest.fn(), replace: jest.fn() };
// Screens register focus/blur side-effects (e.g. DmThreadScreen joining its
// Socket.IO room) through this hook. The manual mock must expose it, otherwise
// every screen calling it throws "useFocusEffect is not a function".
export const useFocusEffect = jest.fn();



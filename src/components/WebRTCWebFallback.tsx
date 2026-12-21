import React from 'react';

class RTCPeerConnectionWebFallback {
  onicecandidate: ((event: unknown) => void) | null = null;
  ontrack: ((event: unknown) => void) | null = null;
  addTrack(): void {}
  async createOffer(): Promise<never> {
    throw new Error('Voice and video calls are not available on web.');
  }
  async setLocalDescription(): Promise<void> {}
  async setRemoteDescription(): Promise<void> {}
  async addIceCandidate(): Promise<void> {}
  close(): void {}
}

export class RTCSessionDescription {
  constructor(public readonly value: unknown) {}
}

export class RTCIceCandidate {
  constructor(public readonly value: unknown) {}
}

export const RTCPeerConnection = RTCPeerConnectionWebFallback;

export const mediaDevices = {
  async getUserMedia(): Promise<never> {
    throw new Error('Camera and microphone calls are not available on web.');
  },
};

export function RTCView(): React.ReactElement | null {
  return null;
}

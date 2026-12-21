/**
 * PROJECT DREXDEL - ACTIVE CALL OVERLAY
 * Renders app-wide on top of everything while a call is ringing or live.
 * Audio calls show a status card; video calls show remote full-screen with
 * the local camera PiP. Accept / reject / end drive the WebRTC machine in
 * LiveChatContext (server-relayed signaling).
 */

import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Dimensions } from 'react-native';
import { RTCView } from 'react-native-webrtc';
import { useLiveChat } from '../../state/LiveChatContext';

const { width, height } = Dimensions.get('window');

export const ActiveCallOverlay: React.FC = () => {
  const { activeCall, localStreamURL, remoteStreamURL, acceptCall, rejectCall, endCall } = useLiveChat();

  if (!activeCall) return null;

  const isIncomingRinging = activeCall.isIncoming && activeCall.status === 'ringing';
  const isVideo = activeCall.mode === 'video';
  const statusLabel =
    activeCall.status === 'ringing'
      ? activeCall.isIncoming
        ? 'Incoming call…'
        : 'Ringing…'
      : 'Connected';

  return (
    <View style={styles.backdrop}>
      {/* Video: remote fills the screen; local camera picture-in-picture */}
      {isVideo && remoteStreamURL ? (
        <RTCView streamURL={remoteStreamURL} style={styles.remoteVideo} objectFit="cover" />
      ) : null}
      {isVideo && localStreamURL ? (
        <View style={styles.pipWrapper}>
          <RTCView streamURL={localStreamURL} style={styles.pipVideo} objectFit="cover" />
        </View>
      ) : null}

      {!isVideo || !remoteStreamURL ? (
        <View style={styles.audioCard}>
          <View style={styles.avatarCircle}>
            <Text style={styles.avatarText}>{isVideo ? '📹' : '📞'}</Text>
          </View>
          <Text style={styles.statusLabel}>{statusLabel}</Text>
          <Text style={styles.metaLabel}>
            Room: {activeCall.roomId.slice(0, 18)} · {isVideo ? 'Video' : 'Voice'}
          </Text>
          {remoteStreamURL ? <Text style={styles.connectedNote}>Audio connected 🔊</Text> : null}
        </View>
      ) : (
        <View style={styles.videoStatusBar}>
          <Text style={styles.videoStatusText}>{statusLabel}</Text>
        </View>
      )}

      <View style={styles.controlsRow}>
        {isIncomingRinging ? (
          <>
            <TouchableOpacity style={[styles.controlButton, styles.rejectButton]} onPress={rejectCall}>
              <Text style={styles.controlIcon}>✕</Text>
              <Text style={styles.controlLabel}>Decline</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.controlButton, styles.acceptButton]} onPress={() => void acceptCall()}>
              <Text style={styles.controlIcon}>✓</Text>
              <Text style={styles.controlLabel}>Accept</Text>
            </TouchableOpacity>
          </>
        ) : (
          <TouchableOpacity style={[styles.controlButton, styles.endButton]} onPress={endCall}>
            <Text style={styles.controlIcon}>✕</Text>
            <Text style={styles.controlLabel}>End</Text>
          </TouchableOpacity>
        )}
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    width,
    height,
    backgroundColor: 'rgba(10, 6, 18, 0.96)',
    zIndex: 9999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  remoteVideo: { position: 'absolute', top: 0, left: 0, width, height },
  pipWrapper: {
    position: 'absolute',
    right: 20,
    top: 80,
    width: 110,
    height: 150,
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: 2,
    borderColor: '#7B2CBF',
    zIndex: 3,
  },
  pipVideo: { width: '100%', height: '100%' },
  audioCard: { alignItems: 'center', marginBottom: 48 },
  avatarCircle: {
    width: 108,
    height: 108,
    borderRadius: 54,
    backgroundColor: '#7B2CBF',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 22,
  },
  avatarText: { fontSize: 42 },
  statusLabel: { fontSize: 22, fontWeight: '900', color: '#FFFFFF' },
  metaLabel: { fontSize: 12, color: '#B8A9D9', marginTop: 8 },
  connectedNote: { fontSize: 13, color: '#2A9D8F', fontWeight: '700', marginTop: 10 },
  videoStatusBar: {
    position: 'absolute',
    top: 60,
    alignSelf: 'center',
    backgroundColor: 'rgba(0,0,0,0.55)',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 12,
  },
  videoStatusText: { color: '#FFFFFF', fontWeight: '700', fontSize: 13 },
  controlsRow: {
    position: 'absolute',
    bottom: 70,
    flexDirection: 'row',
    gap: 28,
  },
  controlButton: {
    width: 84,
    height: 84,
    borderRadius: 42,
    alignItems: 'center',
    justifyContent: 'center',
  },
  acceptButton: { backgroundColor: '#2A9D8F' },
  rejectButton: { backgroundColor: '#E63946' },
  endButton: { backgroundColor: '#E63946' },
  controlIcon: { fontSize: 26, color: '#FFFFFF', fontWeight: '900' },
  controlLabel: { fontSize: 11, color: '#FFFFFF', fontWeight: '700', marginTop: 4 },
});
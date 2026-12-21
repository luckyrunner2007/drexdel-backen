/**
 * PROJECT DREXDEL - SERVER-ISSUED QR COMPONENT
 * FILE: src/components/Security/SecureTicketQR.tsx
 */

import React, { useState } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import QRCode from 'react-native-qrcode-svg';

interface QrProps {
  qrCodeString: string;
}

export const SecureTicketQR: React.FC<QrProps> = ({ qrCodeString }) => {
  const [visualPin] = useState(qrCodeString);

  return (
    <View style={styles.qrBox}>
      {visualPin ? <QRCode value={visualPin} size={170} color="#121214" backgroundColor="#FFFFFF" /> : null}
      <Text style={styles.pinText}>{visualPin}</Text>
      <Text style={styles.alertSubText}>Server-issued security credential</Text>
    </View>
  );
};

const styles = StyleSheet.create({
  qrBox: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#FFFFFF',
    padding: 24,
  },
  pinText: {
    fontSize: 26,
    fontWeight: '900',
    color: '#7B2CBF',
    letterSpacing: 2,
    marginTop: 20,
    fontFamily: 'monospace',
  },
  alertSubText: {
    fontSize: 11,
    color: '#868E96',
    fontWeight: '600',
    marginTop: 4,
  },
});

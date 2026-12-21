/**
 * PROJECT DREXDEL - EVENT BOND ROOM CHAT SCREEN
 * FILE: src/screens/Chat/BondRoomScreen.tsx
 *
 * The group chat chamber for a live event ("Bond Room"). Connects over the
 * realtime Socket.IO channel managed by LiveChatContext, renders the message
 * timeline with polling/reaction options, and pushes typing + text through the
 * wire so every friend in the room sees it instantly.
 */

import React, { useState, useEffect, useRef } from 'react';
import {
  View, Text, StyleSheet, FlatList, TextInput, TouchableOpacity,
  ActivityIndicator, ListRenderItemInfo,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { ChatBubble } from '../../components/Chat/ChatBubble';
import { VotingPollCard } from '../../components/Chat/VotingPollCard';
import { chatApi } from '../../services/api/chatApi';
import { useUser } from '../../state/UserContext';
import { useLiveChat } from '../../state/LiveChatContext';
import { ChatMessage } from '../../@types/events';
import { KeyboardAwareView, useScale, useBottomInset } from '../../components/KeyboardAwareView';

interface BondRoomParams {
  id: string;
  roomName?: string;
}

export const BondRoomScreen: React.FC = () => {
  const params = useLocalSearchParams() as unknown as BondRoomParams;
  const router = useRouter();
  const roomId: string = params.id;
  const roomName = params.roomName || 'Bond Room';

  const { user } = useUser();
  const myId = user?.id || 'me';
  const myName = user?.username || (user?.email?.split('@')[0] ?? 'Me');

  const {
    activeMessages,
    isConnected,
    joinRoomChannel,
    leaveRoomChannel,
    emitTextMessage,
    registerPollVote,
    emitTyping,
    isTyping,
  } = useLiveChat();

  const [inputText, setInputText] = useState('');
  const [loadingHistory, setLoadingHistory] = useState(true);
    const flatListRef = useRef<FlatList>(null);
  const scale = useScale();
  const bottomInset = useBottomInset();

  // Join the socket room on mount + preload history via REST as a fallback.
  useEffect(() => {
    joinRoomChannel(roomId, myId);

    chatApi
      .fetchRoomMessages(roomId)
      .then(() => {
        setTimeout(() => {
          flatListRef.current?.scrollToEnd({ animated: false });
        }, 120);
      })
      .catch(() => {})
      .finally(() => setLoadingHistory(false));

    return () => leaveRoomChannel();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId]);

  const handleSend = () => {
    const text = inputText.trim();
    if (!text) return;
    emitTextMessage(roomId, myId, myName, text);
    setInputText('');
  };

  const renderMessage = ({ item }: ListRenderItemInfo<ChatMessage>) => {
    const isMe = item.senderId === myId;
    if (item.attachedPoll) {
      return (
        <View style={styles.pollWrapper}>
          <VotingPollCard
            pollData={item.attachedPoll}
            currentUserId={myId}
            onVoteOptionSelect={(optionEventId) =>
              item.attachedPoll && registerPollVote(roomId, item.id, item.attachedPoll.id, optionEventId, myId)
            }
          />
        </View>
);
    }
    return (
      <ChatBubble
        senderName={item.senderName}
        text={item.text || ''}
        timestamp={item.createdAt}
        isMe={isMe}
      />
    );
  };
return (
    <KeyboardAwareView style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.backBtn} onPress={() => router.back()}>
          <Text style={[styles.backText, { fontSize: 22 * scale }]}>←</Text>
        </TouchableOpacity>
        <View style={styles.headerTitleWrap}>
          <Text style={[styles.title, { fontSize: 16 * scale }]} numberOfLines={1}>{roomName}</Text>
          <Text style={[styles.connBadge, isConnected ? styles.connOn : styles.connOff]}>
            {isConnected ? '● Live' : '○ Offline'}
          </Text>
        </View>
      </View>

      {loadingHistory ? (
        <View style={styles.center}><ActivityIndicator color="#7B2CBF" /></View>
      ) : (
        <FlatList
          ref={flatListRef as any}
          data={activeMessages}
          keyExtractor={(item, idx) => item.id || `msg_${idx}`}
          renderItem={renderMessage}
          style={styles.list}
          contentContainerStyle={[styles.listContent, { paddingBottom: 10 + bottomInset }]}
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={() => flatListRef.current?.scrollToEnd({ animated: false })}
        />
      )}

      {Object.values(isTyping).some(Boolean) && (
        <Text style={styles.typingHint}>Someone is typing…</Text>
      )}

            <View style={[styles.inputBar, { paddingBottom: 10 + bottomInset }]}>
        <TextInput
          style={[styles.inputField, { fontSize: 15 * scale }]}
          value={inputText}
          onChangeText={(t) => {
            setInputText(t);
            emitTyping(roomId, myId, true);
          }}
          placeholder="Message the room…"
          onSubmitEditing={handleSend}
          returnKeyType="send"
          blurOnSubmit={false}
        />
        <TouchableOpacity style={styles.sendBtn} onPress={handleSend} disabled={!inputText.trim()}>
          <Text style={[styles.sendText, { fontSize: 14 * scale }]}>Send</Text>
        </TouchableOpacity>
      </View>
    </KeyboardAwareView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F8F9FA' },
  header: {
    flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12,
    paddingTop: 44, paddingBottom: 12, borderBottomWidth: 1,
    borderBottomColor: '#E9ECEF', backgroundColor: '#fff',
  },
  backBtn: { padding: 6, marginRight: 6 },
  backText: { fontSize: 22, color: '#212529' },
  headerTitleWrap: { flex: 1, flexDirection: 'row', alignItems: 'center' },
  title: { fontSize: 16, fontWeight: '700', color: '#212529', flexShrink: 1, marginRight: 8 },
  connBadge: { fontSize: 12, fontWeight: '700' },
  connOn: { color: '#22C55E' },
  connOff: { color: '#ADB5BD' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  list: { flex: 1 },
  listContent: { paddingHorizontal: 10, paddingVertical: 12 },
  pollWrapper: { marginVertical: 6 },
  typingHint: { fontSize: 12, color: '#7B2CBF', paddingHorizontal: 16, paddingBottom: 4 },
  inputBar: {
    flexDirection: 'row', alignItems: 'center', padding: 10,
    borderTopWidth: 1, borderTopColor: '#E9ECEF', backgroundColor: '#fff',
  },
  inputField: {
    flex: 1, minHeight: 40, maxHeight: 120, borderWidth: 1, borderColor: '#E9ECEF',
    borderRadius: 18, paddingHorizontal: 14, fontSize: 15, color: '#212529',
    backgroundColor: '#F1F3F5',
  },
  sendBtn: {
    marginLeft: 10, backgroundColor: '#7B2CBF', minWidth: 44, height: 40,
    borderRadius: 20, alignItems: 'center', justifyContent: 'center',
  },
    sendText: { color: '#fff', fontWeight: '700', fontSize: 14 },
});
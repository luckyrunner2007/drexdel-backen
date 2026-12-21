/**
 * PROJECT DREXDEL - DIRECT MESSAGE THREAD SCREEN
 * FILE: src/screens/Chat/DmThreadScreen.tsx
 *
 * 1:1 conversation thread: loads history (cursor pagination), sends new
 * messages optimistically, and marks the thread read on focus.
 * Realtime delivery is fanned out server-side via Socket.IO (chatBroker:
 * new_dm, dm_inbox_update, typing_dm, read_receipt). The socket wiring lives
 * in src/state/LiveChatContext (joinDmChannel/leaveDmChannel/emitDmTyping);
 * history still loads over REST and socket arrivals merge by id, so the
 * screen is fully usable over REST alone when the socket is unavailable.
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View, Text, StyleSheet, FlatList, TextInput, TouchableOpacity,
  ActivityIndicator, ListRenderItemInfo,
} from 'react-native';
import { useLocalSearchParams, useRouter, useFocusEffect } from 'expo-router';
import { conversationApi, DmMessage, ConversationPeer } from '../../services/api/conversationApi';
import { useUser } from '../../state/UserContext';
import { useLiveChat } from '../../state/LiveChatContext';
import { KeyboardAwareView, useScale, useBottomInset, useComposerHeight } from '../../components/KeyboardAwareView';

interface DmThreadParams {
  id: string;
  peerName?: string;
  peerAvatar?: string | null;
  type?: string;
}

export const DmThreadScreen: React.FC = () => {
  const params = useLocalSearchParams() as unknown as DmThreadParams;
  const router = useRouter();
  const conversationId: string = params.id;
  const type = params.type === 'GROUP' ? 'GROUP' : 'DIRECT';
  const fallbackName = params.peerName || 'Chat';

  const { user } = useUser();
  const myId = user?.id || 'me';
  // Realtime DM thread wiring (server-authoritative). `joinDmChannel` emits
  // `join_dm` (membership-checked server-side) so `new_dm` events for THIS
  // thread merge into the list; `dmInboxUpdates` routes other threads to
  // the inbox. History still loads over REST below — socket never replaces it.
  const { activeMessages: liveDmMessages, joinDmChannel, leaveDmChannel, emitDmTyping, groupEvent } = useLiveChat();

  const [messages, setMessages] = useState<DmMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [inputText, setInputText] = useState('');
  const [sending, setSending] = useState(false);
    const flatListRef = useRef<FlatList>(null);
  // Deferred "jump to newest" scrolls. Tracked centrally so unmount cancels
  // them: an orphaned timer used to fire scrollToEnd (which lazily touches
  // react-native internals) against a torn-down list after navigation.
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef(true);
  useEffect(() => () => {
    isMountedRef.current = false;
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
  }, []);
  const scheduleScrollToEnd = useCallback((animated: boolean, delay: number) => {
    // Never arm work once the screen is gone (bootstrap can resolve its last
    // await after unmount): nothing must survive into a dead test env.
    if (!isMountedRef.current) return;
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = setTimeout(() => {
      if (isMountedRef.current) flatListRef.current?.scrollToEnd({ animated });
    }, delay);
  }, []);
  const scale = useScale();
  const bottomInset = useBottomInset();
  const composerHeight = useComposerHeight();

  const peersFromParams: ConversationPeer[] = params.peerName
    ? [{ id: '', name: params.peerName, username: null, avatarUrl: params.peerAvatar || null, isVerified: false }]
    : [];

  const peerName = (messages[0]?.sender as any)?.name || peersFromParams[0]?.name || fallbackName;

  const loadHistory = useCallback(async (before?: string) => {
    const res = await conversationApi.fetchMessages(conversationId, before);
    if (!res.success || !res.data) return;
    const data = res.data;
    setMessages((prev) => data.messages.concat(prev));
    setNextCursor(data.nextCursor);
  }, [conversationId]);

  useEffect(() => {
    let cancelled = false;
    const bootstrap = async () => {
      setLoading(true);
      await loadHistory();
      if (cancelled) return;
      setLoading(false);
      const res = await conversationApi.markRead(conversationId);
      void res;
      // Deferred so the FlatList finishes laying out the loaded history.
      scheduleScrollToEnd(false, 100);
    };
    bootstrap();
    return () => {
      cancelled = true;
    };
  }, [loadHistory, scheduleScrollToEnd]);

  // Join the DM socket room (membership-checked server-side) whenever the
  // thread gains focus; leave on blur. REST history above stays the source
  // of truth — socket events only append.
  useFocusEffect(
    useCallback(() => {
      joinDmChannel(conversationId);
      return () => leaveDmChannel();
    }, [conversationId, joinDmChannel, leaveDmChannel]),
  );

  // Merge realtime arrivals for THIS thread into the REST list by id, so
  // neither path can duplicate messages. Other threads' messages never
  // reach here (LiveChatContext routes them to `dmInboxUpdates`).
  useEffect(() => {
    if (liveDmMessages.length === 0) return;
    setMessages((prev) => {
      const known = new Set(prev.map((m) => m.id));
      const fresh = liveDmMessages.filter(
        (m: any) => m?.conversationId === conversationId && !known.has(m.id),
      ) as unknown as DmMessage[];
      if (fresh.length === 0) return prev;
      // Same ordering as the REST load and the optimistic-send paths:
      // oldest first, newest appended at the end.
      return [...prev, ...fresh];
    });
  }, [liveDmMessages, conversationId]);

  // Mark the thread read when a realtime peer message lands while focused
  // (covers "message arrives while reading" without waiting for refocus).
  useEffect(() => {
    const latest = liveDmMessages[liveDmMessages.length - 1] as any;
    if (latest?.conversationId === conversationId && latest?.senderId && latest.senderId !== myId) {
      void conversationApi.markRead(conversationId);
    }
  }, [liveDmMessages, conversationId, myId]);

  // Close the thread when the group is dissolved or THIS user is removed —
  // the server has deleted the conversation / membership, so the screen must
  // not keep rendering it. Mount-guarded so an event racing teardown can't
  // navigate after unmount.
  useEffect(() => {
    if (!isMountedRef.current) return;
    if (!groupEvent || groupEvent.conversationId !== conversationId) return;
    if (groupEvent.type === 'group_dissolved' || (groupEvent.type === 'member_removed' && groupEvent.userId === myId)) {
      router.back();
    }
  }, [groupEvent, conversationId, myId, router]);

  const loadOlder = async () => {
    if (loadingMore || !nextCursor) return;
    setLoadingMore(true);
    await loadHistory(nextCursor);
    setLoadingMore(false);
  };
  const handleSend = async () => {
    const text = inputText.trim();
    if (!text) return;
    setSending(true);
    const tempId = `local_${Date.now()}`;
    const optimistic: DmMessage = {
      id: tempId,
      conversationId,
      senderId: myId,
      content: text,
      messageType: 'TEXT',
      createdAt: new Date().toISOString(),
      sender: { id: myId, name: user?.username || 'Me' },
    } as DmMessage;
    setMessages((prev) => [...prev, optimistic]);
    setInputText('');
    scheduleScrollToEnd(true, 50);

    const res = await conversationApi.sendMessage(conversationId, text);
    if (!res.success) {
      setMessages((prev) =>
        prev.map((m) => (m.id === tempId ? { ...m, content: `${text}  (not sent)` } : m)),
      );
    } else {
      setMessages((prev) => prev.map((m) => (m.id === tempId ? res.data!.message : m)));
    }
    setSending(false);
  };

  const renderMessage = ({ item }: ListRenderItemInfo<DmMessage>) => {
    const isMe = item.senderId === myId;
    const senderName = isMe ? undefined : item.sender?.name || '…';
    return (
      <View style={[styles.bubbleRow, isMe ? styles.rowRight : styles.rowLeft]}>
        <View style={[styles.bubble, isMe ? styles.bubbleMe : styles.bubbleThem]}>
          {!isMe && senderName ? <Text style={styles.senderName}>{senderName}</Text> : null}
          <Text style={isMe ? styles.textMe : styles.textThem}>{item.content}</Text>
          <Text style={styles.timeText}>{new Date(item.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</Text>
        </View>
      </View>
    );
  };

    return (
    <KeyboardAwareView style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn}>
          <Text style={[styles.backText, { fontSize: 22 * scale }]}>&#8590;</Text>
        </TouchableOpacity>
        <Text style={[styles.title, { fontSize: 16 * scale }]}>{peerName}</Text>
        {type === 'GROUP' ? (
          <TouchableOpacity onPress={() => router.push({ pathname: `/group-info/${conversationId}`, params: { id: conversationId, title: peerName } })}>
            <Text style={[styles.infoText, { fontSize: 14 * scale, paddingHorizontal: 6 * scale }]}>Info</Text>
          </TouchableOpacity>
        ) : (
          <View style={{ flex: 1 }} />
        )}
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color="#7B2CBF" />
        </View>
      ) : (
        <FlatList
          ref={flatListRef as any}
          data={messages}
          keyExtractor={(item) => item.id}
          renderItem={renderMessage}
          // Oldest at the top, newest at the bottom — the same chronology as
          // RoomScreen/BondRoomScreen (the server hands history back
          // oldest-first, and optimistic/realtime sends append at the end).
          // Composer clearance belongs at the BOTTOM of the scroll content.
          contentContainerStyle={[styles.listContent, { paddingBottom: composerHeight + bottomInset }]}
          // Older pages are prepended, so pagination triggers at the START
          // of the list (top), where the older messages appear.
          onStartReached={loadOlder}
          onStartReachedThreshold={0.2}
          ListHeaderComponent={loadingMore ? <ActivityIndicator color="#7B2CBF" style={{ margin: 8 }} /> : null}
          keyboardShouldPersistTaps="handled"
        />
      )}

      <View style={[styles.inputBar, { paddingBottom: 10 + bottomInset }]}>
        <TextInput
          style={[styles.inputField, { fontSize: 15 * scale }]}
          value={inputText}
          onChangeText={(text) => {
            setInputText(text);
            // Typing indicator for the peer (server fans out as `typing_dm`;
            // debouncing lives here at the call site per context contract).
            emitDmTyping(conversationId, text.length > 0);
          }}
          placeholder="Message&#8230;"
          onSubmitEditing={handleSend}
          returnKeyType="send"
          blurOnSubmit={false}
        />
        <TouchableOpacity style={styles.sendBtn} onPress={handleSend} disabled={sending || !inputText.trim()}>
          {sending ? <ActivityIndicator color="#fff" /> : <Text style={[styles.sendText, { fontSize: 14 * scale }]}>Send</Text>}
        </TouchableOpacity>
      </View>
    </KeyboardAwareView>
  );
};
const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F8F9FA' },
  header: {
    flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12,
    paddingTop: 44, paddingBottom: 12, borderBottomWidth: 1, borderBottomColor: '#E9ECEF',
    backgroundColor: '#fff',
  },
  backBtn: { padding: 6, marginRight: 6 },
  backText: { fontSize: 22, color: '#212529' },
  title: { fontSize: 16, fontWeight: '700', color: '#212529' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  listContent: { paddingHorizontal: 10, paddingBottom: 8 },
  bubbleRow: { flexDirection: 'row', marginBottom: 12, width: '100%' },
  rowLeft: { justifyContent: 'flex-start' },
  rowRight: { justifyContent: 'flex-end' },
  bubble: { maxWidth: '82%', borderRadius: 16, padding: 10 },
  bubbleThem: { backgroundColor: '#fff', alignSelf: 'flex-start' },
  bubbleMe: { backgroundColor: '#7B2CBF', alignSelf: 'flex-end' },
  senderName: { fontSize: 11, fontWeight: '700', color: '#7B2CBF', marginBottom: 2 },
  textThem: { fontSize: 15, color: '#212529', lineHeight: 20 },
  textMe: { fontSize: 15, color: '#fff', lineHeight: 20 },
  timeText: { fontSize: 10, color: '#868E96', marginTop: 4, alignSelf: 'flex-end' },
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
  infoText: { color: '#7B2CBF', fontWeight: '700', fontSize: 14, paddingHorizontal: 6 },
});

import React, { useState, useEffect } from 'react';
import { 
  View, 
  Text, 
  StyleSheet, 
  FlatList, 
  ScrollView, 
  TouchableOpacity, 
  TextInput, 
  Dimensions 
} from 'react-native';
import { useRouter } from 'expo-router';
import { DrexdelEvent, EventCategory } from '../../@types/events';
import { EventCard } from '../../components/Discovery/EventCard';
import { useEvents } from '../../state/EventContext';

// Defining structures for category buttons
interface QuickFilterTab {
  id: EventCategory | 'all';
  label: string;
  icon: string;
}

const FILTER_TABS: QuickFilterTab[] = [
  { id: 'all', label: 'All Events', icon: '🌎' },
  { id: 'ai_conference', label: 'Tech & AI', icon: '🤖' },
  { id: 'cosplay', label: 'Cosplay', icon: '🦊' },
  { id: 'party', label: 'Parties', icon: '🎤' },
  { id: 'charity', label: 'Charity', icon: '🕊️' }
];

export const HomeScreen: React.FC = () => {
  const router = useRouter(); // ✅ INSIDE the component
  const { events, isFetchingEvents, refreshGlobalFeed } = useEvents();
  const [searchQuery, setSearchQuery] = useState('');
  const [activeTab, setActiveTab] = useState<EventCategory | 'all'>('all');
  const [orderedEvents, setOrderedEvents] = useState<DrexdelEvent[]>([]);
  const [isRefreshing, setIsRefreshing] = useState(false);

  useEffect(() => {
    runRecommendationSortingEngine();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, searchQuery]);

  // --- THE DREXDEL RECOMMENDATION ALGORITHM ---
  const runRecommendationSortingEngine = () => {
    let result = events.filter(event => {
      const matchesTab = activeTab === 'all' || event.category === activeTab;
      const matchesSearch = event.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
        (event.tags || []).some(t => t.toLowerCase().includes(searchQuery.toLowerCase()));
      return matchesTab && matchesSearch;
    });

    result.sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());

    setOrderedEvents(result);
  };

  const handleRefreshFeed = async () => {
    setIsRefreshing(true);
    try {
      await refreshGlobalFeed(true);
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleEventPress = (item: DrexdelEvent) => {
    router.push({
      pathname: `/event/${item.id}`,
      params: { eventData: JSON.stringify(item) }
    });
  };

  const handleHostEvent = () => {
    router.push('/create-event');
  };

  return (
    <View style={styles.masterFeedContainer}>
      
      {/* Search Header Container node */}
      <View style={styles.headerStickyTop}>
        <TextInput
          style={styles.searchField}
          placeholder="Search AI summits, parties, cosplay..."
          placeholderTextColor="#ADB5BD"
          value={searchQuery}
          onChangeText={setSearchQuery}
          autoCorrect={false}
        />
      </View>

      {/* Main layout loop orchestrator */}
      <FlatList
        data={orderedEvents}
        keyExtractor={item => item.id}
        renderItem={({ item }) => (
          <EventCard
            title={item.title}
            category={item.category.replace('_', ' ')}
            imageUri={item.imageUrl}
            priceTiers={item.ticketTiers}
            isOrganizerVerified={item.isOrganizerVerified}
            onPress={() => handleEventPress(item)}
          />
        )}
        refreshing={isRefreshing || isFetchingEvents}
        onRefresh={handleRefreshFeed}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.listContainerContent}
        
        ListHeaderComponent={
          <View style={styles.horizontalSliderWrapper}>
            <Text style={styles.sliderHeading}>Explore Categories</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.sliderScroll}>
              {FILTER_TABS.map((tab) => {
                const isActive = activeTab === tab.id;
                return (
                  <TouchableOpacity
                    key={tab.id}
                    style={[styles.tabButton, isActive && styles.tabButtonActive]}
                    onPress={() => setActiveTab(tab.id)}
                    activeOpacity={0.8}
                  >
                    <Text style={styles.tabIcon}>{tab.icon}</Text>
                    <Text style={[styles.tabLabel, isActive && styles.tabLabelActive]}>{tab.label}</Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
            <Text style={styles.recommenderAlertLabel}>✨ Curated based on your interests</Text>
          </View>
        }
        ListEmptyComponent={
          <View style={styles.emptyFeedBox}>
            <Text style={styles.emptyTitle}>No events matching around you.</Text>
            <Text style={styles.emptySubtitle}>Try adjusting your filter category choices or widening your search query parameters.</Text>
          </View>
        }
        ListFooterComponent={
          <TouchableOpacity
            style={styles.hostEventButton}
            onPress={handleHostEvent}
            activeOpacity={0.85}
          >
            <Text style={styles.hostEventButtonText}>➕ HOST NEW EVENT</Text>
          </TouchableOpacity>
        }
      />
    </View>
  );
};

const styles = StyleSheet.create({
  masterFeedContainer: {
    flex: 1,
    backgroundColor: '#FAFAFE',
  },
  headerStickyTop: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E9ECEF',
  },
  searchField: {
    backgroundColor: '#F1F3F5',
    borderRadius: 12,
    height: 46,
    paddingHorizontal: 16,
    fontSize: 14,
    color: '#212529',
  },
  listContainerContent: {
    paddingBottom: 40,
  },
  horizontalSliderWrapper: {
    paddingVertical: 16,
    backgroundColor: '#FAFAFE',
  },
  sliderHeading: {
    fontSize: 15,
    fontWeight: '800',
    color: '#121214',
    paddingHorizontal: 16,
    marginBottom: 10,
    textTransform: 'uppercase',
  },
  sliderScroll: {
    paddingHorizontal: 16,
  },
  tabButton: {
    marginRight: 12,
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#E9ECEF',
    paddingVertical: 12,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabButtonActive: {
    backgroundColor: '#7B2CBF',
    borderColor: '#7B2CBF',
  },
  tabIcon: {
    fontSize: 18,
    marginBottom: 4,
  },
  tabLabel: {
    fontSize: 13,
    color: '#495057',
    fontWeight: '600',
  },
  tabLabelActive: {
    color: '#FFFFFF',
  },
  recommenderAlertLabel: {
    marginTop: 10,
    color: '#495057',
    marginLeft: 16,
  },
  hostEventButton: {
    backgroundColor: '#7B2CBF',
    borderRadius: 14,
    paddingVertical: 16,
    paddingHorizontal: 20,
    marginHorizontal: 16,
    marginTop: 16,
    marginBottom: 32,
    alignItems: 'center',
    shadowColor: '#7B2CBF',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.18,
    shadowRadius: 12,
    elevation: 4,
  },
  hostEventButtonText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '800',
  },
  feedWrapperPanel: {
    paddingHorizontal: 16,
  },
  emptyFeedBox: {
    padding: 40,
    alignItems: 'center',
  },
  emptyTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: '#121214',
    marginBottom: 8,
  },
  emptySubtitle: {
    fontSize: 13,
    color: '#6C757D',
    textAlign: 'center',
  },
});
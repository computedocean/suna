import { storyMetadata } from '@/features/marketing/stories/metadata';
import { TheMeterStory } from '@/features/marketing/stories/the-meter/the-meter-story';

export const metadata = storyMetadata('the-meter');

export default function Page() {
  return <TheMeterStory />;
}

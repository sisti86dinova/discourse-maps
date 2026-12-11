# frozen_string_literal: true

RSpec.describe DiscourseMaps do
  fab!(:map_tag) { Fabricate(:tag, name: "map") }

  def map_topic(start_date:, end_date:, created_at:)
    Fabricate(
      :topic,
      tags: [map_tag],
      created_at:,
      bumped_at: created_at
    ).tap do |topic|
      topic.custom_fields[DiscourseMaps::LOCATION_FIELD] = {
        "lat" => 45.0,
        "lng" => 9.0,
        "start_date" => start_date,
        "end_date" => end_date
      }
      topic.save_custom_fields(true)
    end
  end

  fab!(:past) do
    map_topic(
      start_date: "2026-01-10",
      end_date: "2026-01-12",
      created_at: 1.day.ago
    )
  end
  fab!(:long_past) do
    map_topic(
      start_date: "2025-03-01",
      end_date: "2025-03-01",
      created_at: 3.days.ago
    )
  end
  fab!(:ongoing) do
    map_topic(
      start_date: "2026-05-20",
      end_date: "2026-06-10",
      created_at: 4.days.ago
    )
  end
  fab!(:future) do
    map_topic(
      start_date: "2026-09-01",
      end_date: "2026-09-01",
      created_at: 2.days.ago
    )
  end

  before do
    SiteSetting.discourse_maps_enabled = true
    SiteSetting.discourse_maps_map_tag_id = map_tag.id
    freeze_time Time.zone.parse("2026-06-01 12:00")
  end

  def ordered_ids
    DiscourseMaps.map_topics(Guardian.new).map { |t| t[:id] }
  end

  it "orders by creation date by default" do
    expect(ordered_ids).to eq([past.id, future.id, long_past.id, ongoing.id])
  end

  it "orders by event start date" do
    SiteSetting.discourse_maps_list_order = "start_date_asc"
    expect(ordered_ids).to eq([long_past.id, past.id, ongoing.id, future.id])

    SiteSetting.discourse_maps_list_order = "start_date_desc"
    expect(ordered_ids).to eq([future.id, ongoing.id, past.id, long_past.id])
  end

  it "puts ongoing and upcoming events before past ones" do
    SiteSetting.discourse_maps_list_order = "upcoming_first"
    expect(ordered_ids).to eq([ongoing.id, future.id, past.id, long_past.id])
  end

  it "flags past events with the same today as the order" do
    past_flags =
      DiscourseMaps.map_topics(Guardian.new).to_h { |t| [t[:id], t[:past]] }

    expect(past_flags).to eq(
      past.id => true,
      long_past.id => true,
      ongoing.id => false,
      future.id => false
    )
  end

  it "rejects unknown orders" do
    expect { SiteSetting.discourse_maps_list_order = "random" }.to raise_error(
      Discourse::InvalidParameters
    )
  end
end

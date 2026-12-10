# frozen_string_literal: true

require_dependency "enum_site_setting"

module ::DiscourseMaps
  # Choices of discourse_maps_default_date_filter, labelled like the
  # matching options of the /mappa date filter.
  class DefaultDateFilterSetting < EnumSiteSetting
    def self.valid_value?(val)
      values.any? { |v| v[:value] == val.to_s }
    end

    def self.values
      @values ||= [
        { name: "discourse_maps.filters.date_today", value: "today" },
        { name: "discourse_maps.filters.date_upcoming", value: "upcoming" },
      ]
    end

    def self.translate_names?
      true
    end
  end
end

# frozen_string_literal: true

require_dependency "enum_site_setting"

module ::DiscourseMaps
  # Choices of discourse_maps_hide_from_lists, labelled with core's own
  # names for those topic lists.
  class HideFromListsSetting < EnumSiteSetting
    # A list setting is validated as a whole, as a "|"-separated string.
    def self.valid_value?(val)
      val.to_s.split("|").all? { |item| values.any? { |v| v[:value] == item } }
    end

    def self.values
      @values ||= [
        { name: "filters.latest.title", value: "latest" },
        { name: "filters.new.title", value: "new" },
        { name: "filters.unread.title", value: "unread" },
        { name: "filters.top.title", value: "top" },
        { name: "filters.hot.title", value: "hot" },
        { name: "suggested_topics.pill", value: "suggested" },
      ]
    end

    def self.translate_names?
      true
    end
  end
end

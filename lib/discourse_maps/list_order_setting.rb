# frozen_string_literal: true

require_dependency "enum_site_setting"

module ::DiscourseMaps
  # Choices of discourse_maps_list_order: how the /mappa page orders its
  # topics (see DiscourseMaps.order_map_topics).
  class ListOrderSetting < EnumSiteSetting
    def self.valid_value?(val)
      values.any? { |v| v[:value] == val.to_s }
    end

    def self.values
      @values ||=
        %w[created_desc start_date_asc upcoming_first start_date_desc activity_desc].map do |value|
          { name: "discourse_maps.list_order.#{value}", value: value }
        end
    end

    def self.translate_names?
      true
    end
  end
end
